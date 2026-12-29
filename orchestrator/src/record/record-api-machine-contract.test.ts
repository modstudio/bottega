import { expect, test } from 'bun:test'
import { idleRecordApiDeps, idleSubjectDeps } from '../../test/fixtures/record-api.ts'
import { recordApiTestApp } from '../../test/fixtures/record-api-app.ts'
import { identity } from './record-api-identity.fixture.ts'
import { MACHINE_NAMES_PAGE_SIZE } from './record-api-machine.ts'

const contractRoutes = [
  'GET /v1/machine/names',
  'GET /v1/machine/name/resolve',
  'GET /v1/machine/retire/lookup',
  'POST /v1/machine/retire',
] as const

test('machine name routes are registered as one contract', () => {
  const app = recordApiTestApp(identity, { ...idleSubjectDeps(), ...idleRecordApiDeps() })
  const registered = app.routes.map(({ method, path }) => `${method} ${path}`)
  expect(registered).toEqual(expect.arrayContaining([...contractRoutes]))
  expect(MACHINE_NAMES_PAGE_SIZE).toBe(100)
})

test('resolves claimed names in the caller scope and keeps unknown separate from a missing route', async () => {
  const found = {
    status: 'found',
    machineId: '10000000-0000-4000-8000-000000000026',
    shortName: 'current-box',
    claimedNames: ['current-box', 'former-box'],
  }
  const app = recordApiTestApp(
    identity,
    { ...idleSubjectDeps(), ...idleRecordApiDeps() },
    {
      resolveMachineName: async (input: { identity: typeof identity; shortName: string }) => {
        expect(input.identity.user.id).toBe(identity.user.id)
        return input.shortName === 'former-box' ? found : { status: 'unknown' }
      },
    },
  )
  const resolve = (name: string) =>
    app.request(`/v1/machine/name/resolve?shortName=${encodeURIComponent(name)}`)
  const resolved = await resolve('former-box')
  expect(resolved.status).toBe(200)
  expect(await resolved.json()).toEqual(found)
  const unknown = await resolve('unknown-box')
  expect(unknown.status).toBe(200)
  expect(await unknown.json()).toEqual({ status: 'unknown' })
  expect((await resolve('not valid')).status).toBe(400)
})

test('retirement looks up and retires by UUID or name, and reports a refusal as a conflict', async () => {
  const machineId = '10000000-0000-4000-8000-000000000026'
  const match = { id: machineId, shortName: 'former-box', retired: false }
  const retired: unknown[] = []
  const app = recordApiTestApp(
    identity,
    { ...idleSubjectDeps(), ...idleRecordApiDeps() },
    {
      lookupMachineRetirement: async (input: { identity: typeof identity; target: string }) => {
        expect(input.identity.user.id).toBe(identity.user.id)
        return [machineId, 'former-box'].includes(input.target) ? [match] : []
      },
      retireMachine: async (
        input: { identity: typeof identity } & ({ machineId: string } | { shortName: string }),
      ) => {
        expect(input.identity.user.id).toBe(identity.user.id)
        const target = 'machineId' in input ? input.machineId : input.shortName
        if (target === 'unknown-box') throw new Error('unknown machine unknown-box')
        retired.push(target)
        return machineId
      },
    },
  )
  const lookup = (target: string) =>
    app.request(`/v1/machine/retire/lookup?target=${encodeURIComponent(target)}`)
  for (const target of [machineId, 'former-box']) {
    const found = await lookup(target)
    expect(found.status).toBe(200)
    expect(await found.json()).toEqual([match])
  }
  expect(await (await lookup('unknown-box')).json()).toEqual([])
  expect((await lookup('not valid')).status).toBe(400)
  const retire = (body: unknown) =>
    app.request('/v1/machine/retire', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  for (const body of [{ machineId }, { shortName: 'former-box' }]) {
    const response = await retire(body)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ machineId })
  }
  expect(retired).toEqual([machineId, 'former-box'])
  const refused = await retire({ shortName: 'unknown-box' })
  expect(refused.status).toBe(409)
  expect(await refused.json()).toEqual({ error: 'unknown machine unknown-box' })
  expect((await retire({ machineId: 'not-a-uuid' })).status).toBe(400)
})
