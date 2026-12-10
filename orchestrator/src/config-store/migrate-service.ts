// concern: config-store-migrate-service
/** Executes the two-phase legacy config_secret to config_value move. */

import { HostedOpenError } from '../../../shared/hosted-secret-opening.ts'
import type { LegacyConfigReader, UnreachableLegacySpace } from './legacy-reader.ts'
import {
  compareMigrationScopeCounts,
  type ConfigMigrationMapping,
  decideConfigMigrationTargets,
  type MigrationTarget,
} from './migrate-decision.ts'
import type { createConfigStore } from './service.ts'

type ConfigStore = ReturnType<typeof createConfigStore>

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
  status: 'move' | 'already-moved' | 'not-openable-here'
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

export function createConfigMigrationService(input: {
  store: ConfigStore
  legacy: LegacyConfigReader
}) {
  return {
    async migrate(
      mapping: ConfigMigrationMapping,
      options: { dryRun: boolean },
    ): Promise<ConfigMigrationReport> {
      const listing = await input.legacy.list()
      const decision = decideConfigMigrationTargets(listing.rows, mapping)
      const report: ConfigMigrationReport = {
        items: [],
        unreachableSpaces: listing.unreachableSpaces,
        unusedMappings: decision.unusedMappings,
        refusals: [...decision.refusals],
        moved: 0,
        deleted: 0,
        dryRun: options.dryRun,
      }
      const opened: Array<{ target: MigrationTarget; value: string; existing: 'absent' | 'equal' }> = []
      for (const target of decision.targets) {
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
        const setInput = { ...target.input, value }
        const existing = await input.store.compareConfigValue(setInput)
        if (existing === 'different') {
          report.refusals.push(
            `config ${target.input.path} already exists with different contents at the target address; delete or remap it, then rerun with --dry-run`,
          )
          continue
        }
        opened.push({ target, value, existing })
        report.items.push(reportItem(target, existing === 'equal' ? 'already-moved' : 'move'))
      }
      if (report.refusals.length || options.dryRun) return report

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
      report.moved = opened.length
      for (const item of opened) {
        await input.legacy.delete(item.target.row)
        report.deleted += 1
      }
      return report
    },
  }
}
