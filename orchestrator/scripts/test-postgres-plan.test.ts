import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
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

// A test file that takes its database from the environment skips silently when no leg provides one.
function testsNeedingPostgres(): string[] {
  const root = join(import.meta.dir, '..')
  return [...new Bun.Glob('src/**/*.test.ts').scanSync(root)].filter((file) => {
    const source = readFileSync(join(root, file), 'utf8')
    const reads = /process\.env\.BOTTEGA_TEST_\w*(?:URL|CONTAINER)/.test(source)
    const setsItsOwn = /process\.env\.BOTTEGA_TEST_\w+ = /.test(source)
    return reads && !setsItsOwn
  })
}

test('every test file that needs real Postgres has exactly one leg', () => {
  const legFiles = postgresLegs(fixture)
    .map(({ argv }) => argv.at(-1)!)
    .filter((argument) => argument.endsWith('.test.ts'))
  expect(legFiles.sort()).toEqual(testsNeedingPostgres().sort())
})
