import { expect, test } from 'bun:test'
import { HostedOpenError } from '../../../shared/hosted-secret-opening.ts'
import type { LegacyConfigReader } from './legacy-reader.ts'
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
  options: { rows?: LegacyConfigRow[]; openError?: Error; failComparisonAfterWrite?: boolean } = {},
) {
  const legacyRows = options.rows ?? [row()]
  const values = new Map<string, string>()
  const writes: SetConfigInput[] = []
  const deletes: LegacyConfigRow[] = []
  let wrote = false
  const legacy: LegacyConfigReader = {
    list: async () => ({ rows: [...legacyRows], unreachableSpaces: [] }),
    open: async () => {
      if (options.openError) throw options.openError
      return 'fixture-secret'
    },
    delete: async (legacyRow) => {
      deletes.push(legacyRow)
      legacyRows.splice(legacyRows.indexOf(legacyRow), 1)
    },
  }
  const store = {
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

test('an unopenable row is listed and left in place', async () => {
  const state = fixture({
    openError: new HostedOpenError('missing-wrap', 'no wrap for this machine'),
  })
  const report = await state.service.migrate(mapping, { dryRun: false })
  expect(report.items).toEqual([
    expect.objectContaining({ legacyKey: 'LEGACY_TOKEN', status: 'not-openable-here' }),
  ])
  expect(state.writes).toEqual([])
  expect(state.deletes).toEqual([])
  expect(state.legacyRows).toHaveLength(1)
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
