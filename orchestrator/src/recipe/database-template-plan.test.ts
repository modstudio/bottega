import { describe, expect, test } from 'bun:test'
import { databaseTemplateName } from '../lifecycle/change-tree-child-name.ts'
import {
  databaseTemplateDropCommand,
  databaseTemplateInventoryCommand,
  databaseTemplatePlan,
  retainedTemplateHashes,
  schemaHash,
} from './database-template-plan.ts'

function commandStatements(argv: readonly string[]): string[] {
  return argv.flatMap((argument, index) => (argv[index - 1] === '--command' ? [argument] : []))
}

describe('schemaHash', () => {
  test('hashes sorted repo-relative paths and contents', () => {
    const left = schemaHash([
      { path: 'migrations/b.sql', contents: 'b' },
      { path: 'migrations/a.sql', contents: 'a' },
    ])
    expect(left).toBe(
      schemaHash([
        { path: 'migrations/a.sql', contents: 'a' },
        { path: 'migrations/b.sql', contents: 'b' },
      ]),
    )
    expect(left).not.toBe(schemaHash([{ path: 'migrations/a.sql', contents: 'changed' }]))
  })
})

test('template names and clone plans use the twelve-character hash', () => {
  const hash = 'a'.repeat(64)
  expect(databaseTemplateName('my-project', 'app', hash)).toBe('tpl_my_project_app_aaaaaaaaaaaa')
  const plan = databaseTemplatePlan({
    engine: 'postgres',
    project: 'my-project',
    databaseKey: 'app',
    hash,
    dumpPath: '/unused',
  })
  expect(plan.seal?.argv.at(-1)).toBe(
    'ALTER DATABASE "tpl_my_project_app_aaaaaaaaaaaa" WITH IS_TEMPLATE true ALLOW_CONNECTIONS false',
  )
})

test('every Postgres template drop unseals before dropping in separate commands', () => {
  const plan = databaseTemplatePlan({
    engine: 'postgres',
    project: 'my-project',
    databaseKey: 'app',
    hash: 'a'.repeat(64),
    dumpPath: '/unused',
  })
  const direct = databaseTemplateDropCommand('postgres', plan.name)
  const expected = [
    `DO $unseal$ BEGIN IF EXISTS (SELECT FROM pg_database WHERE datname = '${plan.name}' AND datistemplate) THEN ALTER DATABASE "${plan.name}" WITH IS_TEMPLATE false; END IF; END $unseal$`,
    `DROP DATABASE IF EXISTS "${plan.name}" WITH (FORCE)`,
  ]

  expect(commandStatements(plan.drop.argv)).toEqual(expected)
  expect(commandStatements(direct.argv)).toEqual(expected)
  expect(plan.drop.argv.filter((argument) => argument === '--no-psqlrc')).toHaveLength(1)
})

test('retention keeps current, newest other build, and every live hash', () => {
  expect([
    ...retainedTemplateHashes({
      current: 'current',
      live: new Set(['live']),
      manifests: [
        {
          hash: 'old',
          project: 'p',
          databaseKey: 'app',
          engine: 'postgres',
          builtAt: '2026-01-01',
        },
        {
          hash: 'previous',
          project: 'p',
          databaseKey: 'app',
          engine: 'postgres',
          builtAt: '2026-02-01',
        },
      ],
    }),
  ]).toEqual(['current', 'previous', 'live'])
})

test('MariaDB plans one dump for later restores', () => {
  const plan = databaseTemplatePlan({
    engine: 'mariadb',
    project: 'p',
    databaseKey: 'app',
    hash: 'b'.repeat(64),
    dumpPath: '/state/b.sql',
  })
  expect(plan.dump).toMatchObject({ path: '/state/b.sql', output: 'dump' })
})

test('template inventories escape SQL LIKE metacharacters with an engine-safe character', () => {
  const expected =
    "WHERE SCHEMA_NAME LIKE 'tpl!_my!_project!_app!_____________' ESCAPE '!' ORDER BY SCHEMA_NAME LIMIT 1000"
  expect(
    databaseTemplateInventoryCommand({
      engine: 'mariadb',
      project: 'my-project',
      databaseKey: 'app',
    }).argv.at(-1),
  ).toBe(`--execute=SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA ${expected}`)
  expect(
    databaseTemplateInventoryCommand({
      engine: 'postgres',
      project: 'my-project',
      databaseKey: 'app',
    }).argv.at(-1),
  ).toBe(
    "SELECT datname FROM pg_database WHERE datname LIKE 'tpl!_my!_project!_app!_____________' ESCAPE '!' ORDER BY datname LIMIT 1000",
  )
})
