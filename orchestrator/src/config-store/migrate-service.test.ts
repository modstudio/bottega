import { expect, test } from 'bun:test'
import { configVariable, configVariableCollision } from '../../../shared/config-store.ts'
import type { LegacyConfigReader, UnreachableLegacySpace } from './legacy-reader.ts'
import type { ConfigMigrationMapping, LegacyConfigRow } from './migrate-decision.ts'
import { createConfigMigrationService } from './migrate-service.ts'
import type { createConfigStore, SetConfigInput } from './service.ts'

const mapping: ConfigMigrationMapping = {
  LEGACY_TOKEN: { path: 'fixture/token', type: 'token' },
}

function row(): LegacyConfigRow {
  return {
    id: 'legacy-id',
    key: 'LEGACY_TOKEN',
    environment: 'default',
    scope: 'user',
    projectId: null,
    provider: null,
    name: null,
    type: null,
    hint: 'fixt…cret',
    mode: null,
    reachSpaceIds: null,
    dekId: 'dek-id',
    rowVersion: 1,
    updatedAt: new Date(0).toISOString(),
    destinationSpaceId: 'space-id',
  }
}

function fixture(
  options: {
    rows?: LegacyConfigRow[]
    openError?: Error
    unopenable?: boolean
    failComparisonAfterWrite?: boolean
    checkError?: Error
    checkCollision?: boolean
    omitFreshListing?: boolean
    unreachableSpaces?: UnreachableLegacySpace[]
  } = {},
) {
  const legacyRows = options.rows ?? [row()]
  const values = new Map<string, string>()
  const writes: SetConfigInput[] = []
  const deletes: LegacyConfigRow[] = []
  const checkedTargets: { path: string; variable: string }[] = []
  let wrote = false
  const legacy: LegacyConfigReader = {
    list: async () => ({
      rows: [...legacyRows],
      unreachableSpaces: options.unreachableSpaces ?? [],
    }),
    open: async () => {
      if (options.openError) throw options.openError
      if (options.unopenable) return { kind: 'not-openable-here' }
      return { kind: 'opened', value: 'fixture-secret' }
    },
    delete: async (legacyRow) => {
      deletes.push(legacyRow)
      legacyRows.splice(legacyRows.indexOf(legacyRow), 1)
    },
  }
  const store = {
    checkConfigValue: async (input: SetConfigInput) => {
      if (options.checkError) throw options.checkError
      if (options.checkCollision) {
        const collision = configVariableCollision(input.path, checkedTargets)
        if (collision)
          throw new Error(
            `config ${input.path} generates ${configVariable(input.path)}, already used by ${collision.path}; choose a non-colliding path`,
          )
        checkedTargets.push({ path: input.path, variable: configVariable(input.path) })
      }
    },
    compareConfigValue: async (input: SetConfigInput) => {
      if (options.failComparisonAfterWrite && wrote) return 'different' as const
      const value = values.get(input.path)
      return value === undefined ? 'absent' : value === input.value ? 'equal' : 'different'
    },
    setConfig: async (input: SetConfigInput) => {
      wrote = true
      writes.push(input)
      values.set(input.path, input.value)
      return {}
    },
    listConfig: async () =>
      options.omitFreshListing
        ? []
        : writes.length
          ? writes.map((input) => ({
              path: input.path,
              ownerSpaceId: input.project.destinationSpaceId,
              scope: input.scope === 'personal' ? ('user' as const) : ('space' as const),
              projectId: input.project.id ?? null,
              mode: input.mode ?? 'default',
              environment: input.environment ?? 'local',
            }))
          : [...values.keys()].map((path) => ({
              path,
              ownerSpaceId: 'space-id',
              scope: 'user' as const,
              projectId: null,
              mode: 'default' as const,
              environment: 'local' as const,
            })),
  } as unknown as ReturnType<typeof createConfigStore>
  return {
    service: createConfigMigrationService({ store, legacy }),
    values,
    writes,
    deletes,
    legacyRows,
  }
}

test('dry run reports hints only and writes or deletes nothing, including on refusal', async () => {
  const state = fixture({ rows: [row(), { ...row(), id: 'unmapped', key: 'UNMAPPED' }] })
  const report = await state.service.migrate(mapping, { dryRun: true })
  expect(report.refusals).toHaveLength(1)
  expect(report.items.find((item) => item.legacyKey === 'LEGACY_TOKEN')).toMatchObject({
    legacyKey: 'LEGACY_TOKEN',
    targetPath: 'fixture/token',
    hint: 'fixt…cret',
    status: 'move',
  })
  expect(report.items.find((item) => item.legacyKey === 'UNMAPPED')).toMatchObject({
    targetPath: null,
    hint: 'fixt…cret',
    status: 'refused',
  })
  expect(state.writes).toEqual([])
  expect(state.deletes).toEqual([])
  expect(JSON.stringify(report)).not.toContain('fixture-secret')
})

test('reader reachability and unused mappings are preserved in the report', async () => {
  const unreachableSpace = {
    spaceId: 'unreachable-space-id',
    slug: 'unreachable-space',
    reason: 'forbidden',
  }
  const state = fixture({ unreachableSpaces: [unreachableSpace] })
  const report = await state.service.migrate(
    { ...mapping, UNUSED_TOKEN: { path: 'unused/token', type: 'token' } },
    { dryRun: true },
  )
  expect(report.unreachableSpaces).toEqual([unreachableSpace])
  expect(report.unusedMappings).toEqual(['UNUSED_TOKEN'])
})

test('an unopenable row is listed and left in place', async () => {
  const state = fixture({ unopenable: true })
  const report = await state.service.migrate(mapping, { dryRun: false })
  expect(report.items).toEqual([
    expect.objectContaining({ legacyKey: 'LEGACY_TOKEN', status: 'not-openable-here' }),
  ])
  expect(state.writes).toEqual([])
  expect(state.deletes).toEqual([])
  expect(state.legacyRows).toHaveLength(1)
})

test('a skipped row is reported in dry and live runs and never written or deleted', async () => {
  for (const dryRun of [true, false]) {
    const state = fixture()
    const report = await state.service.migrate({ LEGACY_TOKEN: { skip: true } }, { dryRun })
    expect(report.items).toEqual([
      expect.objectContaining({ legacyKey: 'LEGACY_TOKEN', status: 'skipped' }),
    ])
    expect(report.skipped).toBe(1)
    expect(report.refusals).toEqual([])
    expect(state.writes).toEqual([])
    expect(state.deletes).toEqual([])
    expect(state.legacyRows).toHaveLength(1)
  }
})

test('one path in two destination spaces passes the store collision rule and migrates both', async () => {
  const state = fixture({
    rows: [row(), { ...row(), id: 'other-legacy-id', destinationSpaceId: 'other-space-id' }],
    checkCollision: true,
  })
  const report = await state.service.migrate(mapping, { dryRun: false })
  expect(report.refusals).toEqual([])
  expect(report.items).toEqual([
    expect.objectContaining({ destinationSpaceId: 'space-id', status: 'move' }),
    expect.objectContaining({ destinationSpaceId: 'other-space-id', status: 'move' }),
  ])
  expect(state.writes.map((input) => input.project.destinationSpaceId)).toEqual([
    'space-id',
    'other-space-id',
  ])
  expect(state.deletes).toHaveLength(2)
})

test('open or post-write verification failure stops before every delete', async () => {
  const opening = fixture({ openError: new Error('authentication failed') })
  await expect(opening.service.migrate(mapping, { dryRun: false })).rejects.toThrow(
    'authentication failed',
  )
  expect(opening.deletes).toEqual([])

  const verification = fixture({ failComparisonAfterWrite: true })
  await expect(verification.service.migrate(mapping, { dryRun: false })).rejects.toThrow(
    'did not verify after migration',
  )
  expect(verification.deletes).toEqual([])
})

test('an equal existing target is skipped, deleted after verification, and reruns with no work', async () => {
  const state = fixture()
  state.values.set('fixture/token', 'fixture-secret')
  const report = await state.service.migrate(mapping, { dryRun: false })
  expect(report.items[0]?.status).toBe('already-moved')
  expect(report.moved).toBe(1)
  expect(report.deleted).toBe(1)
  expect(state.writes).toEqual([])
  const rerun = await state.service.migrate(mapping, { dryRun: false })
  expect(rerun.items).toEqual([])
  expect(rerun.moved).toBe(0)
})

test('a different existing target and an unmapped row refuse a real run before writes or deletes', async () => {
  const conflict = fixture()
  conflict.values.set('fixture/token', 'someone-elses-value')
  const conflictReport = await conflict.service.migrate(mapping, { dryRun: false })
  expect(conflictReport.refusals).toContain(
    'config fixture/token already exists at the target address with a different value, type or reach; delete or remap it, then rerun with --dry-run',
  )
  expect(conflict.writes).toEqual([])
  expect(conflict.deletes).toEqual([])
  expect(conflict.legacyRows).toHaveLength(1)
  expect(conflict.values.get('fixture/token')).toBe('someone-elses-value')

  const unmapped = fixture({ rows: [{ ...row(), key: 'UNMAPPED' }] })
  const unmappedReport = await unmapped.service.migrate(mapping, { dryRun: false })
  expect(unmappedReport.refusals).toHaveLength(1)
  expect(unmapped.writes).toEqual([])
  expect(unmapped.deletes).toEqual([])
  expect(unmapped.legacyRows).toHaveLength(1)
})

test('dry run refuses a value collision before writing', async () => {
  const state = fixture({
    checkError: new Error(
      'config fixture/token generates FIXTURE_TOKEN, already used by fixture-token; choose a non-colliding path',
    ),
  })
  const report = await state.service.migrate(mapping, { dryRun: true })
  expect(report.refusals).toEqual([
    'config fixture/token generates FIXTURE_TOKEN, already used by fixture-token; choose a non-colliding path',
  ])
  expect(state.writes).toEqual([])
  expect(state.deletes).toEqual([])
})

test('fresh target counts stop deletion when a written address is absent from the store listing', async () => {
  const state = fixture({ omitFreshListing: true })
  await expect(state.service.migrate(mapping, { dryRun: false })).rejects.toThrow(
    'config migration counts do not match per scope',
  )
  expect(state.writes).toHaveLength(1)
  expect(state.deletes).toEqual([])
})
