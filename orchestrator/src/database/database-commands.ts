// concern: database
/** Owns database maintenance command behavior. Must not know CLI grammar. */

import type { Database } from 'bun:sqlite'
import { existsSync, statfsSync, statSync } from 'node:fs'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal } from '../../../shared/refusal.ts'
import { withMachineUpdateLockUnlessHeld } from '../../../shared/update-lock.ts'
import { fillProjectRecordIds } from '../project/project-record-identity.ts'
import { drainDeliveredOutboxPayloads, drainSupersededOutboxRows } from '../record/outbox-prune.ts'
import { RefusalError } from '../refusal-error.ts'
import { overrideRequestFacts, passRefusal } from '../refusal-override/refusal-override-pass.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'
import {
  formatMigrationInFlightRun,
  type MigrationInFlightRun,
  migrationInFlightRuns,
} from '../run/migration-in-flight-runs.ts'
import { reconcileRun } from '../run/run-artifacts.ts'
import {
  backfillSpecSha,
  DB_PATH,
  migrateDatabase,
  migrationAuthorityRefusal,
  openReadOnlyDatabase,
  tryWriteContention,
  withDatabaseForMigrationStep,
  withSynchronousDatabaseForMigrationStep,
} from './db.ts'
import {
  clearMigrationDrain,
  migrationDrainForUpdate,
  setMigrationDrain,
} from './migration-drain.ts'
import { decideMigrationDrain } from './migration-drain-decision.ts'
import { MIGRATION_LIVE_ROWS } from './migration-drop-check.ts'
import { migrationDropDryRun } from './migration-drop-dry-run.ts'
import { claimMigrationWindow, clearMigrationWindow } from './migration-window.ts'
import { migrationWindow } from './migration-window-state.ts'
import {
  migrationApplied,
  migrationJournal,
  migrationState,
  storeJournalPosition,
} from './migrations.ts'
import {
  applyRunFilesystemIdentityMigration,
  discoverRunFilesystemIdentityMigration,
  liveRunFilesystemMigrationRefusal,
  type RunFilesystemMigrationReport,
} from './run-filesystem-identity.ts'

export type DatabaseCommandPresentation = { log(value: string): void }
type MigrateCommandActions = {
  assertAuthority?(): void
  inFlightRuns(): Promise<MigrationInFlightRun[]>
  migrate(input?: { beforeMigration?: string }): {
    path: string
    versions: string[]
    created?: boolean
  }
  migrateCutover?(): {
    path: string
    versions: string[]
    created?: boolean
    files?: RunFilesystemMigrationReport
  }
  contracted(): Promise<boolean>
  needsPreCutoverPass?(): boolean
  fill(): Promise<unknown>
  backfill(): { updated: number; missing: number }
  migrationDecision?(): ReturnType<typeof decideMigrationDrain>
  withMigrationFence?(migration: string, action: () => Promise<void>): Promise<void>
  withMigrationWindow?(action: () => Promise<void>): Promise<void>
  recordOverride?(reason: string): void
}

const PROJECT_IDENTITY_CONTRACT_MIGRATION = '0115_project_identity_contract'
const RUN_FILESYSTEM_IDENTITY_CUTOVER = '0121_run_filesystem_identity_cutover'

type MigrateCommandOptions = {
  authorityRefusal?: () => string | null
  lockWaitMs?: number
  dryRun?: boolean
  journal?: string
  json?: boolean
}

export const MIGRATION_DRAIN_REFUSAL_EXIT_CODE = 75

type IncrementalVacuumSetupDependencies = {
  databasePath?: string
  freeBytes?: (path: string) => number
  now?: () => number
  inFlightRuns?: (database: Database) => MigrationInFlightRun[]
}

export type IncrementalVacuumSetupDecision =
  | { action: 'convert' }
  | {
      action: 'skip:already-incremental' | 'skip:insufficient-space' | 'skip:runs-in-flight'
      shortfallBytes?: number
      inFlightRuns?: number
    }

export function decideIncrementalVacuumSetup(input: {
  autoVacuumMode: number
  storeBytes: number
  freeBytes: number
  inFlightRuns: number
}): IncrementalVacuumSetupDecision {
  if (input.autoVacuumMode === 2) return { action: 'skip:already-incremental' }
  if (input.inFlightRuns > 0)
    return { action: 'skip:runs-in-flight', inFlightRuns: input.inFlightRuns }
  const shortfallBytes = input.storeBytes * 2 - input.freeBytes
  if (shortfallBytes > 0) return { action: 'skip:insufficient-space', shortfallBytes }
  return { action: 'convert' }
}

const OUTBOX_INCREMENTAL_VACUUM_PAGES = 1_000

export function releaseIncrementalVacuumPages(): 'released' | 'not-incremental' {
  return withSynchronousDatabaseForMigrationStep((database) => {
    const mode = database
      .query<{ auto_vacuum: number }, []>('PRAGMA auto_vacuum')
      .get()!.auto_vacuum
    if (mode !== 2) return 'not-incremental'
    database.exec(`PRAGMA incremental_vacuum(${OUTBOX_INCREMENTAL_VACUUM_PAGES})`)
    return 'released'
  })
}

export function setupIncrementalVacuumAfterMachineUpdate(
  presentation: DatabaseCommandPresentation,
  dependencies: IncrementalVacuumSetupDependencies = {},
): void {
  const path = dependencies.databasePath ?? DB_PATH
  const before = statSync(path).size
  const freeBytes =
    dependencies.freeBytes?.(path) ??
    (() => {
      const volume = statfsSync(path)
      return Number(volume.bavail) * Number(volume.bsize)
    })()
  const facts = withSynchronousDatabaseForMigrationStep((database) => ({
    autoVacuumMode: database.query<{ auto_vacuum: number }, []>('PRAGMA auto_vacuum').get()!
      .auto_vacuum,
    inFlightRuns: (dependencies.inFlightRuns ?? migrationInFlightRuns)(database).length,
  }))
  const decision = decideIncrementalVacuumSetup({
    ...facts,
    storeBytes: before,
    freeBytes,
  })
  if (decision.action !== 'convert') {
    const reason =
      decision.action === 'skip:already-incremental'
        ? 'store is already incremental'
        : decision.action === 'skip:runs-in-flight'
          ? `${decision.inFlightRuns} runs are in flight`
          : `${decision.shortfallBytes} bytes short`
    presentation.log(
      `incremental vacuum setup skipped: ${reason}; retry with ${PLATFORM_SLUG} machine update`,
    )
    return
  }
  const now = dependencies.now ?? performance.now.bind(performance)
  const started = now()
  let pruned = 0
  let released = { released: 0, more: false }
  withSynchronousDatabaseForMigrationStep((database) => {
    pruned = drainSupersededOutboxRows(database).deleted
    released = drainDeliveredOutboxPayloads(database, { now: Date.now() })
    database.exec('PRAGMA auto_vacuum=INCREMENTAL')
    database.exec('VACUUM')
    database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  })
  const after = statSync(path).size
  presentation.log(
    `outbox released ${released.released} payloads; backlog remains ${released.more ? 'yes' : 'no'}`,
  )
  presentation.log(
    `incremental vacuum setup: pruned ${pruned} rows, ${before} bytes before, ${after} bytes after, ${Math.round(now() - started)}ms elapsed`,
  )
}

export class MigrationDrainRefusalError extends RefusalError {
  readonly exitCode = MIGRATION_DRAIN_REFUSAL_EXIT_CODE
}

/** Runs only from the migration runner while its BEGIN IMMEDIATE lock is held. */
export function applyRunFilesystemIdentityCutover(
  database: Database,
): RunFilesystemMigrationReport {
  const plans = discoverRunFilesystemIdentityMigration(database)
  const refusal = liveRunFilesystemMigrationRefusal(database)
  if (refusal) throw new Error(refusal)
  return applyRunFilesystemIdentityMigration(plans)
}

async function withAdditiveMigrationWindow(action: () => Promise<void>): Promise<void> {
  if (!existsSync(DB_PATH)) return action()
  const state = withSynchronousDatabaseForMigrationStep((database) => {
    const journal = migrationJournal()
    const position = storeJournalPosition(database, journal)
    if (position.state === 'pending-not-found') {
      throw new Error(`migration journal does not contain pending migration ${position.migration}`)
    }
    const migration = journal[position.index]?.tag ?? null
    if (!migration) return { inherited: false, marked: false }
    const active = migrationWindow(database)
    if (active?.migration === migration && active.pid === process.ppid) {
      return { inherited: true, marked: true }
    }
    claimMigrationWindow(database, migration)
    return { inherited: false, marked: true }
  })
  try {
    await action()
  } finally {
    if (state.marked && !state.inherited) {
      withSynchronousDatabaseForMigrationStep((database) => clearMigrationWindow(database))
    }
  }
}

function defaultMigrateCommandActions(options: MigrateCommandOptions = {}): MigrateCommandActions {
  return {
    assertAuthority: () => {
      const refusal = (options.authorityRefusal ?? migrationAuthorityRefusal)()
      if (refusal) throw new Error(refusal)
    },
    inFlightRuns: () =>
      existsSync(DB_PATH)
        ? withDatabaseForMigrationStep(async (database) => migrationInFlightRuns(database))
        : Promise.resolve([]),
    migrate: migrateDatabase,
    // Past the cutover, pending drops must meet their check in the one guarded pass that follows.
    needsPreCutoverPass: () => {
      if (!existsSync(DB_PATH)) return true
      const database = openReadOnlyDatabase()
      try {
        return (
          !migrationApplied(database, RUN_FILESYSTEM_IDENTITY_CUTOVER) ||
          !migrationState(database).pending.some((entry) => entry.drops?.length)
        )
      } finally {
        database.close()
      }
    },
    contracted: () =>
      existsSync(DB_PATH)
        ? withDatabaseForMigrationStep(async (database) =>
            migrationApplied(database, PROJECT_IDENTITY_CONTRACT_MIGRATION),
          )
        : Promise.resolve(false),
    fill: () => withDatabaseForMigrationStep((database) => fillProjectRecordIds(database)),
    backfill: backfillSpecSha,
    migrationDecision: () => {
      if (!existsSync(DB_PATH)) return { action: 'apply-now' }
      const database = openReadOnlyDatabase()
      try {
        const journal = migrationJournal()
        const position = storeJournalPosition(database, journal)
        if (position.state === 'pending-not-found') {
          throw new Error(
            `migration journal does not contain pending migration ${position.migration}`,
          )
        }
        return decideMigrationDrain({
          journal,
          storeVersion: position.index,
        })
      } finally {
        database.close()
      }
    },
    withMigrationFence: async (migration, action) => {
      const inherited = withSynchronousDatabaseForMigrationStep((database) => {
        const active = migrationDrainForUpdate(database)
        if (
          active?.phase === 'migrating' &&
          active.migration === migration &&
          active.pid === process.ppid
        ) {
          return true
        }
        if (active) {
          throw new Error(
            `migration drain is already active for ${active.migration} (holder pid ${active.pid})`,
          )
        }
        setMigrationDrain(database, migration, 'migrating')
        return false
      })
      try {
        await action()
      } finally {
        if (!inherited) {
          withSynchronousDatabaseForMigrationStep((database) => clearMigrationDrain(database))
        }
      }
    },
    withMigrationWindow: withAdditiveMigrationWindow,
    recordOverride: (reason) =>
      tryWriteContention({
        resourceKind: 'store',
        resourceKey: 'migration-drain',
        eventKind: 'invalidation',
        cause: `operator forced an in-flight migration: ${reason}`,
      }),
    migrateCutover: () => {
      let files: RunFilesystemMigrationReport | undefined
      const migrated = migrateDatabase({
        passDrop: (database, subject) => passRefusal(MIGRATION_LIVE_ROWS, subject, database),
        beforeApply: {
          migration: RUN_FILESYSTEM_IDENTITY_CUTOVER,
          action(database) {
            files = applyRunFilesystemIdentityCutover(database)
          },
        },
      })
      return { ...migrated, files }
    },
  }
}

/** Whether the runs in flight stop this migration; true when the entry passed `database.runs-in-flight`. */
function assertInFlightMigrationAllowed(input: {
  decision: ReturnType<typeof decideMigrationDrain> | undefined
  runs: MigrationInFlightRun[]
  presentation: DatabaseCommandPresentation
}): boolean {
  if (!input.decision || input.decision.action === 'apply-now' || input.runs.length === 0)
    return false
  const names = input.runs.map(formatMigrationInFlightRun).join(', ')
  if (!passRefusal('database.runs-in-flight', { kind: 'machine', id: 'migrate' })) {
    throw new MigrationDrainRefusalError(
      refusal(
        'database.runs-in-flight',
        `refusing non-additive migration while orchestrator runs are in flight: ${names}`,
        [
          { kind: 'command', argv: [PLATFORM_SLUG, 'machine', 'update'] },
          overrideRemedy('database.runs-in-flight'),
        ],
      ),
    )
  }
  input.presentation.log(`forcing migration; these orchestrator runs will fail: ${names}`)
  return true
}

function reportInFlightRuns(
  presentation: DatabaseCommandPresentation,
  runs: MigrationInFlightRun[],
): void {
  presentation.log(`runs in flight before migration: ${runs.length}`)
  for (const run of runs) presentation.log(`  ${formatMigrationInFlightRun(run)}`)
}

async function performMigration(
  presentation: DatabaseCommandPresentation,
  actions: MigrateCommandActions,
  decision: ReturnType<typeof decideMigrationDrain> | undefined,
): Promise<void> {
  const inFlight = await actions.inFlightRuns()
  reportInFlightRuns(presentation, inFlight)
  const forced = assertInFlightMigrationAllowed({ decision, runs: inFlight, presentation })
  if (forced && decision?.action === 'fence') {
    actions.recordOverride?.(overrideRequestFacts('database.runs-in-flight')?.reason ?? '')
  }
  await finishMigration(presentation, actions)
}

async function migrateCommandUnderLock(
  presentation: DatabaseCommandPresentation,
  actions?: MigrateCommandActions,
  options: MigrateCommandOptions = {},
): Promise<void> {
  actions ??= defaultMigrateCommandActions(options)
  actions.assertAuthority?.()
  const decision = actions.migrationDecision?.()
  if (decision?.action === 'fence' && actions.withMigrationFence) {
    await actions.withMigrationFence(decision.migration, () =>
      performMigration(presentation, actions!, decision),
    )
    return
  }
  if (decision?.action === 'apply-now' && actions.withMigrationWindow) {
    await actions.withMigrationWindow(() => performMigration(presentation, actions!, decision))
    return
  }
  await performMigration(presentation, actions, decision)
}

export async function migrateCommand(
  presentation: DatabaseCommandPresentation,
  actions?: MigrateCommandActions,
  options: MigrateCommandOptions = {},
): Promise<void> {
  if (options.dryRun) {
    const exitCode = migrationDropDryRun(presentation, options)
    if (exitCode) process.exitCode = exitCode
    return
  }
  if (options.journal !== undefined || options.json)
    throw new Error('--journal and --json require --dry-run')
  return withMachineUpdateLockUnlessHeld(
    () => migrateCommandUnderLock(presentation, actions, options),
    process.env,
    { waitMs: options.lockWaitMs },
    'machine migrate',
  )
}

async function finishMigration(
  presentation: DatabaseCommandPresentation,
  actions: MigrateCommandActions,
): Promise<void> {
  const alreadyContracted = await actions.contracted()
  const before = alreadyContracted
    ? { path: '', versions: [] }
    : actions.migrate({ beforeMigration: PROJECT_IDENTITY_CONTRACT_MIGRATION })
  if (!alreadyContracted) await actions.fill()
  const beforeCutover =
    actions.needsPreCutoverPass?.() === false
      ? { versions: [] }
      : actions.migrate({ beforeMigration: RUN_FILESYSTEM_IDENTITY_CUTOVER })
  const after: {
    path: string
    versions: string[]
    files?: RunFilesystemMigrationReport
  } = actions.migrateCutover?.() ?? actions.migrate()
  const files = after.files
  if (files) {
    presentation.log(
      `run identity files: ${files.foldersRenamed} folders renamed, ${files.markersWritten} markers written, ${files.leaseFilesRenamed} leases renamed, ${files.retainedRefsRenamed} retained refs renamed, ${files.refGuardsRenamed} ref guards renamed, ${files.coordinatorLogsMoved} coordinator logs moved, ${files.leftAndReported.length} left and reported`,
    )
    for (const item of files.leftAndReported) presentation.log(`  left: ${item}`)
  }
  const migrated = {
    path: after.path,
    versions: [...before.versions, ...beforeCutover.versions, ...after.versions],
  }
  if (migrated.versions.length === 0) presentation.log(`schema already current: ${migrated.path}`)
  else {
    presentation.log(`migrated ${migrated.path}`)
    for (const version of migrated.versions) presentation.log(`  applied ${version}`)
  }
  const backfilled = actions.backfill()
  presentation.log(
    `spec_sha backfill: ${backfilled.updated} updated, ${backfilled.missing} prompt files missing`,
  )
}

export function reconcileCommand(id: string, presentation: DatabaseCommandPresentation): void {
  presentation.log(reconcileRun(id))
}
