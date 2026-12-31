import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { POSTGRES_PARTS, postgresLegs } from './test-postgres-plan.ts'

const fixture = {
  port: '5432',
  container: 'test-container',
  falsifyMode: '',
  sourceOrchDb: '/fixture/orchestrator.db',
  sourceHubDb: '/fixture/hub.db',
}

test.each([
  ['', false],
  ['', true],
  ['revoke-project-select', false],
  ['revoke-project-select', true],
] as const)(
  'Postgres parts cover the plan once with falsify=%j and withoutLiveImport=%j',
  (falsifyMode, withoutLiveImport) => {
    const inputs = { ...fixture, falsifyMode }
    const all = postgresLegs(inputs, { withoutLiveImport })
    const partitioned = POSTGRES_PARTS.flatMap((part) =>
      postgresLegs(inputs, { part, withoutLiveImport }),
    )
    const byName = (left: (typeof all)[number], right: (typeof all)[number]) =>
      left.name.localeCompare(right.name)
    expect(partitioned.sort(byName)).toEqual(all.sort(byName))
  },
)

test('Postgres parts preserve RLS falsification and the record remigration order', () => {
  const rls = postgresLegs(fixture, { part: 'rls' })
  const record = postgresLegs(fixture, { part: 'record' })
  expect(rls.map(({ argv }) => argv.at(-1))).toEqual(['src/postgres/postgres-migrate-rls.test.ts'])
  const readOnly = record.findIndex(({ name }) => name === 'readOnlyMembership')
  expect(record[readOnly + 1]?.argv).toEqual(['bun', 'src/cli/orch.ts', 'record', 'migrate'])
  expect(
    postgresLegs({ ...fixture, falsifyMode: 'revoke-project-select' }, { part: 'rls' })[0]?.env,
  ).toHaveProperty('BOTTEGA_TEST_POSTGRES_FALSIFY', 'revoke-project-select')
})

test('the migrations part uses dedicated databases', () => {
  const databases = postgresLegs(fixture, { part: 'migrations' })
    .flatMap(({ env }) => Object.values(env))
    .filter((value) => /^postgres(?:ql)?:\/\//.test(value))
    .map((value) => new URL(value).pathname)
  expect(databases.length).toBeGreaterThan(0)
  expect(databases).not.toContain('/postgres')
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
  const legs = POSTGRES_PARTS.flatMap((part) => postgresLegs(fixture, { part }))
  expect(legs.filter(({ argv }) => argv.includes('../hub'))).toHaveLength(1)
  const legFiles = legs
    .map(({ argv }) => argv.at(-1)!)
    .filter((argument) => argument.endsWith('.test.ts'))
  expect(legFiles.sort()).toEqual(testsNeedingPostgres().sort())
})
