import { expect, test } from 'bun:test'
import { postgresLegs } from './test-postgres-plan.ts'

const fixture = {
  port: '5432',
  container: 'test-container',
  falsifyMode: '',
  sourceOrchDb: '/fixture/orchestrator.db',
  sourceHubDb: '/fixture/hub.db',
}

test('Postgres parts select every leg exactly once', () => {
  const all = postgresLegs(fixture)
  const rls = postgresLegs(fixture, { part: 'rls' })
  const rest = postgresLegs(fixture, { part: 'rest' })
  expect(rls.map(({ argv }) => argv.at(-1))).toEqual(['src/postgres/postgres-migrate-rls.test.ts'])
  expect([...rls, ...rest].map(({ name }) => name).sort()).toEqual(
    [...new Set(all.map(({ name }) => name))].sort(),
  )
  const readOnly = rest.findIndex(({ name }) => name === 'readOnlyMembership')
  expect(rest[readOnly + 1]?.argv).toEqual(['bun', 'src/cli/orch.ts', 'record', 'migrate'])
  expect(
    postgresLegs({ ...fixture, falsifyMode: 'revoke-project-select' }, { part: 'rls' })[0]?.env,
  ).toHaveProperty('BOTTEGA_TEST_POSTGRES_FALSIFY', 'revoke-project-select')
})
