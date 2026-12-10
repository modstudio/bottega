import { expect, test } from 'bun:test'
import type { ConfigSecret } from '../../../shared/config-client.ts'
import {
  compareMigrationScopeCounts,
  decideConfigMigrationTargets,
  type LegacyConfigRow,
} from './migrate-decision.ts'

function row(overrides: Partial<LegacyConfigRow> = {}): LegacyConfigRow {
  return {
    id: crypto.randomUUID(),
    key: 'LEGACY_TOKEN',
    environment: 'default',
    scope: 'user',
    projectId: null,
    provider: null,
    name: null,
    type: null,
    hint: 'fixt…text',
    mode: null,
    reachSpaceIds: null,
    dekId: 'dek-id',
    rowVersion: 1,
    updatedAt: new Date(0).toISOString(),
    destinationSpaceId: 'space-id',
    ...overrides,
  } as ConfigSecret & { destinationSpaceId: string }
}

test('typed and named rows preserve their ruled paths, selectors, and scopes', () => {
  const typed = row({
    key: 'github/work/token#live@local',
    provider: 'github',
    name: 'work',
    type: 'token',
    mode: 'live',
    environment: 'local',
    scope: 'space',
    projectId: 'project-id',
  })
  const account = row({ key: 'ACCOUNT_TOKEN', reachSpaceIds: ['project-space'] })
  const decision = decideConfigMigrationTargets([typed, account], {
    ACCOUNT_TOKEN: { path: 'fixture/token', type: 'token' },
  })
  expect(decision.refusals).toEqual([])
  expect(decision.targets.map((target) => target.input)).toEqual([
    {
      path: 'github/work/token',
      type: 'token',
      project: { id: 'project-id', spaceId: 'space-id', destinationSpaceId: 'space-id' },
      scope: 'shared',
      account: false,
      reachSpaceIds: null,
      mode: 'live',
      environment: 'local',
    },
    {
      path: 'fixture/token',
      type: 'token',
      project: { id: null, spaceId: 'space-id', destinationSpaceId: 'space-id' },
      scope: 'personal',
      account: true,
      reachSpaceIds: ['project-space'],
      mode: 'default',
      environment: 'local',
    },
  ])
})

test('all mapping and conversion problems are returned together with unused entries', () => {
  const decision = decideConfigMigrationTargets(
    [row(), row({ key: 'future/type#default@local', provider: 'future', type: 'future' })],
    {
      UNUSED: { path: 'INVALID', type: 'unknown' },
    },
  )
  expect(decision.refusals).toHaveLength(3)
  expect(decision.refusals.join('\n')).toContain('LEGACY_TOKEN has no mapping')
  expect(decision.refusals.join('\n')).toContain('future/type#default@local has no mapping')
  expect(decision.refusals.join('\n')).toContain('mapping UNUSED has unknown type unknown')
  expect(decision.unusedMappings).toEqual(['UNUSED'])
})

test('two names cannot map to one target address', () => {
  const decision = decideConfigMigrationTargets([row({ key: 'FIRST' }), row({ key: 'SECOND' })], {
    FIRST: { path: 'fixture/token', type: 'token' },
    SECOND: { path: 'fixture/token', type: 'token' },
  })
  expect(decision.targets).toEqual([])
  expect(decision.refusals).toEqual([
    'legacy configs FIRST, SECOND map to fixture/token in one scope; give each a distinct path and retry',
  ])
})

test('two target paths cannot generate the same config variable', () => {
  const decision = decideConfigMigrationTargets([row({ key: 'FIRST' }), row({ key: 'SECOND' })], {
    FIRST: { path: 'a-b/token', type: 'token' },
    SECOND: { path: 'a/b/token', type: 'token' },
  })
  expect(decision.targets).toEqual([])
  expect(decision.refusals).toEqual([
    'legacy config paths a-b/token, a/b/token generate the same variable A_B_TOKEN; give each a non-colliding path and retry',
  ])
})

test('one target path can migrate at two space addresses', () => {
  const decision = decideConfigMigrationTargets(
    [row(), row({ id: crypto.randomUUID(), destinationSpaceId: 'other-space-id' })],
    { LEGACY_TOKEN: { path: 'fixture/token', type: 'token' } },
  )
  expect(decision.refusals).toEqual([])
  expect(decision.targets.map((target) => target.input.path)).toEqual([
    'fixture/token',
    'fixture/token',
  ])
})

test('a skip mapping yields no target or refusal and counts as used', () => {
  const decision = decideConfigMigrationTargets([row()], { LEGACY_TOKEN: { skip: true } })
  expect(decision.targets).toEqual([])
  expect(decision.skippedRows).toHaveLength(1)
  expect(decision.refusals).toEqual([])
  expect(decision.unusedMappings).toEqual([])
})

test('a skip mapping with no legacy row is unused', () => {
  const decision = decideConfigMigrationTargets([], { MISSING: { skip: true } })
  expect(decision.targets).toEqual([])
  expect(decision.skippedRows).toEqual([])
  expect(decision.refusals).toEqual([])
  expect(decision.unusedMappings).toEqual(['MISSING'])
})

test('a mapping for a typed row is unused because typed columns own its target', () => {
  const typed = row({
    key: 'github/work/token#live@local',
    provider: 'github',
    name: 'work',
    type: 'token',
    mode: 'live',
    environment: 'local',
  })
  const decision = decideConfigMigrationTargets([typed], {
    [typed.key]: { path: 'ignored/token', type: 'token' },
  })
  expect(decision.targets[0]?.input.path).toBe('github/work/token')
  expect(decision.unusedMappings).toEqual([typed.key])
})

test('a plain-typed row without a mapping is refused with a sealed-type remedy', () => {
  const typed = row({
    key: 'postgres/owner/url#default@local',
    provider: 'postgres',
    name: 'owner',
    type: 'url',
  })
  const decision = decideConfigMigrationTargets([typed], {})
  expect(decision.targets).toEqual([])
  expect(decision.refusals).toEqual([
    'legacy config postgres/owner/url#default@local has no mapping; add a mapping entry with a sealed type to --mapping and retry',
  ])
})

test('a plain-typed row uses its legacy-key mapping to a sealed type', () => {
  const typed = row({
    key: 'postgres/owner/url#default@local',
    provider: 'postgres',
    name: 'owner',
    type: 'url',
  })
  const decision = decideConfigMigrationTargets([typed], {
    [typed.key]: { path: 'postgres/owner/connection-url', type: 'connection-url' },
  })
  expect(decision.refusals).toEqual([])
  expect(decision.targets[0]?.input).toMatchObject({
    path: 'postgres/owner/connection-url',
    type: 'connection-url',
  })
  expect(decision.unusedMappings).toEqual([])
})

test('a mapping entry with a plain type is refused by entry name', () => {
  const decision = decideConfigMigrationTargets([row()], {
    LEGACY_TOKEN: { path: 'fixture/url', type: 'url' },
  })
  expect(decision.targets).toEqual([])
  expect(decision.refusals).toEqual([
    'mapping LEGACY_TOKEN has plain type url; the legacy value is sealed, so use a sealed type',
  ])
})

test('count comparison reports only mismatched personal, shared, project, and account scopes', () => {
  const decision = decideConfigMigrationTargets(
    [
      row({ key: 'PERSONAL' }),
      row({ key: 'PROJECT', projectId: 'project-id' }),
      row({ key: 'SHARED', scope: 'space' }),
      row({ key: 'ACCOUNT', reachSpaceIds: ['project-space'] }),
    ],
    Object.fromEntries(
      ['PERSONAL', 'PROJECT', 'SHARED', 'ACCOUNT'].map((key, index) => [
        key,
        { path: `fixture-${index}/token`, type: 'token' },
      ]),
    ),
  )
  const mismatches = compareMigrationScopeCounts(decision.targets, decision.targets.slice(0, 2))
  expect(mismatches).toEqual([
    { scope: 'space-id/personal/', expected: 2, actual: 1 },
    { scope: 'space-id/shared/', expected: 1, actual: 0 },
  ])
})
