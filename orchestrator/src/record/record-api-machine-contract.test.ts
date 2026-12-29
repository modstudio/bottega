import { expect, test } from 'bun:test'
import { idleRecordApiDeps, idleSubjectDeps } from '../../test/fixtures/record-api.ts'
import { recordApiTestApp } from '../../test/fixtures/record-api-app.ts'
import { identity } from './record-api-identity.fixture.ts'
import { MACHINE_NAMES_PAGE_SIZE } from './record-api-machine.ts'

const contractRoutes = ['GET /v1/machine/names', 'GET /v1/machine/name/resolve'] as const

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
