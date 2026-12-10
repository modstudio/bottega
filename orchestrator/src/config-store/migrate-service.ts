// concern: config-store-migrate-service
/** Executes the two-phase legacy config_secret to config_value move. */

import type { LegacyConfigReader, UnreachableLegacySpace } from './legacy-reader.ts'
import {
  type ConfigMigrationMapping,
  compareMigrationScopeCounts,
  decideConfigMigrationTargets,
  legacyConfigSelectors,
  type MigrationTarget,
} from './migrate-decision.ts'
import type { createConfigStore } from './service.ts'

type ConfigStore = ReturnType<typeof createConfigStore>
type MigrationDeps = { store: ConfigStore; legacy: LegacyConfigReader }
type OpenedTarget = {
  target: MigrationTarget
  value: string
  existing: 'absent' | 'equal'
}

type ConfigMigrationItem = {
  legacyKey: string
  destinationSpaceId: string
  scope: string
  projectId: string | null
  targetPath: string | null
  type: string | null
  mode: string | null
  environment: string
  hint: string | null
  status: 'move' | 'already-moved' | 'not-openable-here' | 'refused'
}
export type ConfigMigrationReport = {
  items: ConfigMigrationItem[]
  unreachableSpaces: UnreachableLegacySpace[]
  unusedMappings: string[]
  refusals: string[]
  moved: number
  deleted: number
  dryRun: boolean
}

const reportItem = (
  target: MigrationTarget,
  status: ConfigMigrationItem['status'],
): ConfigMigrationItem => ({
  legacyKey: target.row.key,
  destinationSpaceId: target.row.destinationSpaceId,
  scope: target.row.scope,
  projectId: target.row.projectId ?? null,
  targetPath: target.input.path,
  type: target.input.type,
  mode: target.input.mode ?? 'default',
  environment: target.input.environment ?? 'local',
  hint: target.row.hint ?? null,
  status,
})

const refusedRowItem = (row: MigrationTarget['row']): ConfigMigrationItem => ({
  legacyKey: row.key,
  destinationSpaceId: row.destinationSpaceId,
  scope: row.scope,
  projectId: row.projectId ?? null,
  targetPath: null,
  type: null,
  ...legacyConfigSelectors(row),
  hint: row.hint ?? null,
  status: 'refused',
})

async function openPlannedTargets(
  input: MigrationDeps,
  targets: readonly MigrationTarget[],
  report: ConfigMigrationReport,
): Promise<OpenedTarget[]> {
  const opened: OpenedTarget[] = []
  for (const target of targets) {
    const result = await input.legacy.open(target.row)
    if (result.kind === 'not-openable-here') {
      report.items.push(reportItem(target, 'not-openable-here'))
      continue
    }
    const value = result.value
    try {
      await input.store.checkConfigValue({ ...target.input, value })
    } catch (error) {
      report.refusals.push(error instanceof Error ? error.message : String(error))
      report.items.push(reportItem(target, 'refused'))
      continue
    }
    const existing = await input.store.compareConfigValue({ ...target.input, value })
    if (existing === 'different') {
      report.refusals.push(
        `config ${target.input.path} already exists with different contents at the target address; delete or remap it, then rerun with --dry-run`,
      )
      report.items.push(reportItem(target, 'refused'))
      continue
    }
    opened.push({ target, value, existing })
    report.items.push(reportItem(target, existing === 'equal' ? 'already-moved' : 'move'))
  }
  return opened
}

async function writeAndVerifyTargets(input: MigrationDeps, opened: readonly OpenedTarget[]) {
  for (const item of opened) {
    if (item.existing === 'absent')
      await input.store.setConfig({ ...item.target.input, value: item.value })
  }
  for (const item of opened) {
    const result = await input.store.compareConfigValue({
      ...item.target.input,
      value: item.value,
    })
    if (result !== 'equal')
      throw new Error(
        `config ${item.target.input.path} did not verify after migration; repair the target and rerun with --dry-run`,
      )
  }
}

async function listedMigrationTargets(input: MigrationDeps, opened: readonly OpenedTarget[]) {
  const listed: MigrationTarget[] = []
  for (const item of opened) {
    const target = item.target
    const rows = await input.store.listConfig(target.input.project, target.input.path)
    const matches = rows.filter(
      (row) =>
        row.ownerSpaceId === target.input.project.destinationSpaceId &&
        row.path === target.input.path &&
        row.scope === (target.input.scope === 'personal' ? 'user' : 'space') &&
        row.projectId === target.input.project.id &&
        row.mode === (target.input.mode ?? 'default') &&
        row.environment === (target.input.environment ?? 'local'),
    )
    listed.push(...matches.map(() => target))
  }
  return listed
}

async function assertMatchingScopeCounts(input: MigrationDeps, opened: readonly OpenedTarget[]) {
  const listed = await listedMigrationTargets(input, opened)
  const mismatches = compareMigrationScopeCounts(
    opened.map((item) => item.target),
    listed,
  )
  if (mismatches.length)
    throw new Error(
      `config migration counts do not match per scope: ${mismatches
        .map((count) => `${count.scope} expected ${count.expected}, found ${count.actual}`)
        .join('; ')}; repair the target and rerun with --dry-run`,
    )
}

async function deleteLegacyTargets(
  input: MigrationDeps,
  opened: readonly OpenedTarget[],
  report: ConfigMigrationReport,
) {
  for (const item of opened) {
    await input.legacy.delete(item.target.row)
    report.deleted += 1
  }
}

export function createConfigMigrationService(input: MigrationDeps) {
  return {
    async migrate(
      mapping: ConfigMigrationMapping,
      options: { dryRun: boolean },
    ): Promise<ConfigMigrationReport> {
      const listing = await input.legacy.list()
      const decision = decideConfigMigrationTargets(listing.rows, mapping)
      const report: ConfigMigrationReport = {
        items: listing.rows
          .filter((row) => !decision.targets.some((target) => target.row === row))
          .map(refusedRowItem),
        unreachableSpaces: listing.unreachableSpaces,
        unusedMappings: decision.unusedMappings,
        refusals: [...decision.refusals],
        moved: 0,
        deleted: 0,
        dryRun: options.dryRun,
      }
      const opened = await openPlannedTargets(input, decision.targets, report)
      if (report.refusals.length || options.dryRun) return report

      await writeAndVerifyTargets(input, opened)
      await assertMatchingScopeCounts(input, opened)
      report.moved = opened.length
      await deleteLegacyTargets(input, opened, report)
      return report
    },
  }
}
