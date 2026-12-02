import { expect, test } from 'bun:test'
import { idleRecordApiDeps, idleSubjectDeps } from '../../test/fixtures/record-api.ts'
import { recordApiTestApp } from '../../test/fixtures/record-api-app.ts'
import { identity } from './record-api-identity.fixture.ts'

const contractRoutes = [
  'POST /v1/config/machine-credentials',
  'GET /v1/config/machine-credentials',
  'DELETE /v1/config/machine-credentials/:machineId',
] as const

test('machine credential routes are registered as a single contract', () => {
  const app = recordApiTestApp(identity, { ...idleSubjectDeps(), ...idleRecordApiDeps() })
  const registered = app.routes.map(({ method, path }) => `${method} ${path}`)
  expect(registered).toEqual(expect.arrayContaining([...contractRoutes]))
})
