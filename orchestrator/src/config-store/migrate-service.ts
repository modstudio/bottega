// concern: config-store-migrate-service
/** Executes the two-phase legacy config_secret to config_value move. */

import { HostedOpenError } from '../../../shared/hosted-secret-opening.ts'
import type { LegacyConfigReader, UnreachableLegacySpace } from './legacy-reader.ts'
import {
  type ConfigMigrationMapping,
  compareMigrationScopeCounts,
  decideConfigMigrationTargets,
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

export type ConfigMigrationItem = {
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
  mode: row.mode ?? 'default',
  environment: row.environment === 'default' ? 'local' : row.environment,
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
    let value: string
    try {
      value = await input.legacy.open(target.row)
    } catch (error) {
      if (error instanceof HostedOpenError && error.reason === 'missing-wrap') {
        report.items.push(reportItem(target, 'not-openable-here'))
        continue
      }
      throw error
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
  const verified: MigrationTarget[] = []
  for (const item of opened) {
    const result = await input.store.compareConfigValue({
      ...item.target.input,
      value: item.value,
    })
    if (result !== 'equal')
      throw new Error(
        `config ${item.target.input.path} did not verify after migration; repair the target and rerun with --dry-run`,
      )
    verified.push(item.target)
  }
  return verified
}

function assertMatchingScopeCounts(
  opened: readonly OpenedTarget[],
  verified: readonly MigrationTarget[],
) {
  const mismatches = compareMigrationScopeCounts(
    opened.map((item) => item.target),
    verified,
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

      const verified = await writeAndVerifyTargets(input, opened)
      assertMatchingScopeCounts(opened, verified)
      report.moved = opened.length
      await deleteLegacyTargets(input, opened, report)
      return report
    },
  }
}
