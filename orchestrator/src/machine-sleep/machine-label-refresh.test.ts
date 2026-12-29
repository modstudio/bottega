import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { createHetznerClient } from './hetzner-client.ts'
import { bestEffortRefreshMachineLabels } from './machine-label-refresh.ts'

const id = '10000000-0000-4000-8000-000000000011'
const other = '10000000-0000-4000-8000-000000000012'
const idKey = `${PLATFORM_SLUG}-machine-id`
const nameKey = `${PLATFORM_SLUG}-machine`
const purposeKey = `${PLATFORM_SLUG}-purpose`

test('owner adopts old provider labels once and preserves all other labels and IP settings', async () => {
  const old: Record<string, string> = { [nameKey]: 'old-box', project: 'example' }
  const server = {
    id: 23,
    name: 'old-box',
    status: 'running',
    labels: { ...old, [idKey]: id },
    location: { name: 'hil' },
    server_type: { name: 'cx23' },
    public_net: { ipv4: { id: 31 }, ipv6: { id: 32 } },
  }
  const ipv4 = { id: 31, type: 'ipv4', ip: '192.0.2.31', labels: { ...old }, auto_delete: true }
  const ipv6 = { id: 32, type: 'ipv6', ip: '2001:db8::/64', labels: { ...old }, auto_delete: false }
  const imageLabels: Record<string, string> = { ...old, [purposeKey]: 'sleep', location: 'hil' }
  const sleep = { id: 51, status: 'available', created: '2026-12-01', labels: imageLabels }
  const foreignLabels: Record<string, string> = { ...sleep.labels, [idKey]: other }
  const foreign = { ...sleep, id: 52, labels: foreignLabels }
  const resources = {
    '/servers/23': { server },
    '/primary_ips/31': { primary_ip: ipv4 },
    '/primary_ips/32': { primary_ip: ipv6 },
    '/images/51': { image: sleep },
    '/images/52': { image: foreign },
  }
  const writes: string[] = []
  const transport = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.pathname === '/metadata/id') return new Response('23\n')
    if (url.pathname === '/images') {
      const selector = url.searchParams.get('label_selector')
      expect(selector).toContain(`,${purposeKey}=sleep`)
      return Response.json({
        images: selector?.startsWith(`${idKey}=${id},`)
          ? [sleep, foreign].filter(({ labels }) => labels[idKey] === id)
          : [sleep, foreign].filter(
              ({ labels }) => labels[nameKey] === 'old-box' || labels[nameKey] === 'new-box',
            ),
      })
    }
    const envelope = resources[url.pathname as keyof typeof resources]
    if (!envelope) throw new Error(`unexpected fixture provider path ${url.pathname}`)
    if (init?.method === 'PUT') {
      const data = JSON.parse(String(init.body))
      expect(Object.keys(data)).toEqual(['labels'])
      Object.values(envelope)[0]!.labels = data.labels
      writes.push(url.pathname)
    }
    return Response.json(envelope)
  }
  const client = await createHetznerClient({
    resolveCredential: async () => ({ state: 'resolved', value: 'fake-credential' }),
    fetch: transport as typeof fetch,
    apiOrigin: 'https://provider.example.test',
    metadataInstanceIdUrl: 'https://provider.example.test/metadata/id',
  })
  const deps = {
    provider: () => 'hetzner',
    client: async () => client,
    identity: () => ({ id, name: 'new-box', formerNames: ['old-box'] }),
  }

  expect(await bestEffortRefreshMachineLabels('fixture retry', deps)).toBeNull()
  expect(writes).toEqual(['/servers/23', '/primary_ips/31', '/primary_ips/32', '/images/51'])
  const current = { [idKey]: id, [nameKey]: 'new-box', project: 'example' }
  for (const item of [server, ipv4, ipv6]) expect(item.labels).toEqual(current)
  expect(sleep.labels).toEqual({ ...current, [purposeKey]: 'sleep', location: 'hil' })
  expect(foreign.labels[idKey]).toBe(other)
  expect([ipv4.auto_delete, ipv6.auto_delete]).toEqual([true, false])

  writes.length = 0
  expect(await bestEffortRefreshMachineLabels('fixture retry', deps)).toBeNull()
  expect(writes).toEqual([])
})

test('owner skips unconfigured machines and presents a one-line retry message on provider failure', async () => {
  const dependencies = {
    provider: () => '',
    client: async () => {
      throw new Error('offline\nreason')
    },
    identity: () => ({ id, name: 'new-box', formerNames: [] }),
  }
  expect(await bestEffortRefreshMachineLabels('fixture retry', dependencies)).toBeNull()
  expect(
    await bestEffortRefreshMachineLabels('fixture retry', {
      ...dependencies,
      provider: () => 'hetzner',
    }),
  ).toBe('Hetzner label refresh skipped: offline reason; retry fixture retry')
})
