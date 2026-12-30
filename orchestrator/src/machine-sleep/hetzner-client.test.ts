import { afterEach, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { OptionalConfigResolution } from '../config-store/runtime.ts'

type OptionalCredentialResolver = (path: string) => Promise<OptionalConfigResolution>

import { createHetznerClient, HetznerApiError } from './hetzner-client.ts'

const originalFetch = globalThis.fetch
const machineLabel = `${PLATFORM_SLUG}-machine`

afterEach(() => {
  globalThis.fetch = originalFetch
})

const resolveToken: OptionalCredentialResolver = async (path) => {
  expect(path).toBe('hetzner/token')
  return { state: 'resolved', value: 'test-token' }
}

const action = { id: 11, status: 'running' as const }
const server = {
  id: 22,
  name: 'box',
  status: 'running',
  labels: { [machineLabel]: 'linux-1' },
  server_type: { name: 'ccx33' },
  location: { name: 'ash' },
  public_net: { ipv4: { id: 33 }, ipv6: { id: 44 } },
}
const serverResponse = {
  ...server,
  location: {
    id: 4,
    name: 'ash',
    city: 'Ashburn, VA',
    country: 'US',
    description: 'Ashburn, VA',
    network_zone: 'us-east',
  },
  public_net: {
    ipv4: { id: 33, ip: '192.0.2.1', blocked: false, dns_ptr: 'box.example.com' },
    ipv6: { id: 44, ip: '2001:db8::/64', blocked: false, dns_ptr: [] },
  },
}
const serverWithoutIpv4 = {
  ...server,
  id: 23,
  name: 'ipv6-only-box',
  public_net: { ipv4: null, ipv6: { id: 45 } },
}
const serverWithoutIpv4Response = {
  ...serverResponse,
  id: 23,
  name: 'ipv6-only-box',
  public_net: {
    ipv4: null,
    ipv6: { id: 45, ip: '2001:db8:1::/64', blocked: false, dns_ptr: [] },
  },
}
const image = {
  id: 55,
  status: 'available',
  created: '2026-12-09T12:00:00Z',
  labels: { [machineLabel]: 'linux-1' },
}
const primaryIps = [
  { id: 33, type: 'ipv4' as const, ip: '192.0.2.1', labels: { [machineLabel]: 'linux-1' } },
  { id: 44, type: 'ipv6' as const, ip: '2001:db8::/64', labels: { [machineLabel]: 'linux-1' } },
]

function requestParts(input: RequestInfo | URL, init?: RequestInit) {
  const request = input instanceof Request ? input : new Request(input, init)
  return { request, url: new URL(request.url) }
}

function json(value: unknown, status = 200, headers?: HeadersInit): Response {
  return Response.json(value, { status, headers })
}

test('exposes the provider error code from a refused server creation', async () => {
  const client = await createHetznerClient({
    resolveCredential: resolveToken,
    fetch: (async () =>
      json(
        { error: { code: 'primary_ip_assigned', message: 'addresses unavailable' } },
        422,
      )) as unknown as typeof fetch,
  })
  const result = client.createServer({
    name: 'fixture',
    serverType: 'ccx33',
    location: 'ash',
    imageId: 55,
    ipv4Id: 33,
    ipv6Id: 44,
    sshKeyIds: [],
  })
  await expect(result).rejects.toBeInstanceOf(HetznerApiError)
  await expect(result).rejects.toMatchObject({ code: 'primary_ip_assigned' })
})

test('issues every Hetzner call with the account token and declared request shapes', async () => {
  const seen: Array<{ method: string; path: string; query: string; body: unknown }> = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { request, url } = requestParts(input, init)
    if (url.hostname === '169.254.169.254') return new Response('22\n')
    expect(request.headers.get('authorization')).toBe('Bearer test-token')
    const body = request.body ? await request.clone().json() : null
    seen.push({ method: request.method, path: url.pathname, query: url.search, body })

    if (request.method === 'DELETE') return new Response(null, { status: 204 })
    if (url.pathname.endsWith('/actions/poweron')) return json({ action })
    if (url.pathname.endsWith('/actions/create_image')) return json({ action, image })
    if (url.pathname === '/v1/actions/11') return json({ action })
    if (url.pathname === '/v1/images/55') return json({ image })
    if (url.pathname === '/v1/images') return json({ images: [image] })
    if (url.pathname === '/v1/primary_ips') return json({ primary_ips: primaryIps })
    if (url.pathname === '/v1/ssh_keys') return json({ ssh_keys: [{ id: 66 }, { id: 77 }] })
    if (url.pathname === '/v1/primary_ips/33') return json({ primary_ip: { id: 33 } })
    if (url.pathname === '/v1/servers' && request.method === 'POST')
      return json({ server: serverResponse, action })
    if (url.pathname === '/v1/servers')
      return json({ servers: [serverResponse, serverWithoutIpv4Response] })
    if (url.pathname === '/v1/servers/22') return json({ server: serverResponse })
    throw new Error(`unexpected request ${request.method} ${url}`)
  }) as typeof fetch

  const client = await createHetznerClient({ resolveCredential: resolveToken })
  expect(await client.getServer(22)).toEqual(server)
  expect(await client.getServersByLabel(`${machineLabel}=linux-1`)).toEqual([
    server,
    serverWithoutIpv4,
  ])
  expect(await client.powerOnServer(22)).toEqual(action)
  expect(
    await client.createImage(22, {
      description: 'sleep snapshot',
      labels: { [machineLabel]: 'linux-1' },
    }),
  ).toEqual({ action, image })
  expect(await client.getAction(11)).toEqual(action)
  expect(await client.getImage(55)).toEqual(image)
  expect(await client.listImagesByLabel(`${machineLabel}=linux-1`)).toEqual([image])
  expect(await client.listPrimaryIpsByLabel(`${machineLabel}=linux-1`)).toEqual(primaryIps)
  expect(await client.listSshKeyIds()).toEqual([66, 77])
  await client.deleteImage(55)
  await client.updatePrimaryIp(33, {
    autoDelete: false,
    labels: { [machineLabel]: 'linux-1' },
  })
  expect(
    await client.createServer({
      name: 'box',
      serverType: 'ccx33',
      location: 'ash',
      imageId: 55,
      ipv4Id: 33,
      ipv6Id: 44,
      sshKeyIds: [66],
      labels: { [machineLabel]: 'linux-1' },
      userData: '#cloud-config\nssh_deletekeys: false\n',
    }),
  ).toEqual({ server, action })
  await client.deleteServer(22)
  expect(await client.readOwnServerId()).toBe(22)

  expect(seen).toEqual([
    { method: 'GET', path: '/v1/servers/22', query: '', body: null },
    {
      method: 'GET',
      path: '/v1/servers',
      query: `?label_selector=${PLATFORM_SLUG}-machine%3Dlinux-1`,
      body: null,
    },
    { method: 'POST', path: '/v1/servers/22/actions/poweron', query: '', body: null },
    {
      method: 'POST',
      path: '/v1/servers/22/actions/create_image',
      query: '',
      body: {
        type: 'snapshot',
        description: 'sleep snapshot',
        labels: { [machineLabel]: 'linux-1' },
      },
    },
    { method: 'GET', path: '/v1/actions/11', query: '', body: null },
    { method: 'GET', path: '/v1/images/55', query: '', body: null },
    {
      method: 'GET',
      path: '/v1/images',
      query: `?label_selector=${PLATFORM_SLUG}-machine%3Dlinux-1&type=snapshot`,
      body: null,
    },
    {
      method: 'GET',
      path: '/v1/primary_ips',
      query: `?label_selector=${PLATFORM_SLUG}-machine%3Dlinux-1`,
      body: null,
    },
    { method: 'GET', path: '/v1/ssh_keys', query: '', body: null },
    { method: 'DELETE', path: '/v1/images/55', query: '', body: null },
    {
      method: 'PUT',
      path: '/v1/primary_ips/33',
      query: '',
      body: { auto_delete: false, labels: { [machineLabel]: 'linux-1' } },
    },
    {
      method: 'POST',
      path: '/v1/servers',
      query: '',
      body: {
        name: 'box',
        server_type: 'ccx33',
        location: 'ash',
        image: 55,
        ssh_keys: [66],
        labels: { [machineLabel]: 'linux-1' },
        user_data: '#cloud-config\nssh_deletekeys: false\n',
        public_net: { ipv4: 33, ipv6: 44 },
      },
    },
    { method: 'DELETE', path: '/v1/servers/22', query: '', body: null },
  ])
})

test('429 refusal reports the provider allowance and reset remedy', async () => {
  globalThis.fetch = (async () =>
    json({ error: { code: 'rate_limit_exceeded', message: 'rate limit exceeded' } }, 429, {
      'ratelimit-limit': '3600',
      'ratelimit-remaining': '0',
      'ratelimit-reset': '1796821200',
    })) as unknown as typeof fetch
  const client = await createHetznerClient({ resolveCredential: resolveToken })
  await expect(client.getServer(22)).rejects.toThrow(
    'Hetzner API rate limit reached (0 of 3600 requests remain)\nrefusal: hetzner.rate-limit\ncleared by: retry after 1796821200',
  )
})

test('malformed API body reports the endpoint, issue path, and shape remedy', async () => {
  globalThis.fetch = (async () =>
    json({ server: { id: 'not-a-number' } })) as unknown as typeof fetch
  const client = await createHetznerClient({ resolveCredential: resolveToken })
  await expect(client.getServer(22)).rejects.toThrow(
    `Hetzner API response from /servers/22 did not match its declared shape (server.id: Invalid input: expected number, received string)\nrefusal: hetzner.api-shape\ncleared by: check the Hetzner API version and retry the ${PLATFORM_SLUG} command`,
  )
})

test('setting the account token clears the missing-token refusal', async () => {
  let called = false
  globalThis.fetch = (async () => {
    called = true
    return json({})
  }) as unknown as typeof fetch
  await expect(
    createHetznerClient({ resolveCredential: async () => ({ state: 'absent' }) }),
  ).rejects.toThrow(
    `credential hetzner/token does not resolve on this machine\nrefusal: hetzner.token-missing\ncleared by: ${PLATFORM_SLUG} config set hetzner/token --account --reach all --type token`,
  )
  expect(called).toBe(false)
  await createHetznerClient({ resolveCredential: resolveToken })
})

test('retains label selectors while collecting every matching page', async () => {
  const selector = `${machineLabel} in (current-box,former-box)`
  const client = await createHetznerClient({
    resolveCredential: resolveToken,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const { url } = requestParts(input, init)
      expect(url.searchParams.get('label_selector')).toBe(selector)
      const last = url.searchParams.get('page') === '2'
      return json({
        images: [{ ...image, id: last ? 62 : 61 }],
        meta: { pagination: { next_page: last ? null : 2 } },
      })
    }) as typeof fetch,
  })
  expect((await client.listImagesByLabel(selector)).map(({ id }) => id)).toEqual([61, 62])
})
