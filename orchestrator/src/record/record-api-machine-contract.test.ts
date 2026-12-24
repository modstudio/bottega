import { expect, test } from 'bun:test'
import { idleRecordApiDeps, idleSubjectDeps } from '../../test/fixtures/record-api.ts'
import { recordApiTestApp } from '../../test/fixtures/record-api-app.ts'
import { identity } from './record-api-identity.fixture.ts'
import { MACHINE_NAMES_PAGE_SIZE } from './record-api-machine.ts'

const contractRoutes = ['GET /v1/machine/names'] as const

test('machine name routes are registered as one contract', () => {
  const app = recordApiTestApp(identity, { ...idleSubjectDeps(), ...idleRecordApiDeps() })
  const registered = app.routes.map(({ method, path }) => `${method} ${path}`)
  expect(registered).toEqual(expect.arrayContaining([...contractRoutes]))
  expect(MACHINE_NAMES_PAGE_SIZE).toBe(100)
})
