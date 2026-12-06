import { expect, test } from 'bun:test'
import { idleRecordApiDeps, idleSubjectDeps } from '../../test/fixtures/record-api.ts'
import { recordApiTestApp } from '../../test/fixtures/record-api-app.ts'
import { identity } from './record-api-identity.fixture.ts'

const contractRoutes = ['GET /v1/projects/page'] as const

test('paged project route is registered as a record contract', () => {
  const app = recordApiTestApp(identity, { ...idleSubjectDeps(), ...idleRecordApiDeps() })
  const registered = app.routes.map(({ method, path }) => `${method} ${path}`)
  expect(registered).toEqual(expect.arrayContaining([...contractRoutes]))
})
