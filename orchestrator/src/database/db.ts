// concern: database
/** Knows store location, connection authority, schema lifecycle, transactions, and fixture seeding. Must not know worktrees, runs, routing, reviews, contracts, transports, CLI adapters, or Docker resources. */
import { constants, Database } from 'bun:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import {
  accessSync,
  existsSync,
  constants as fileConstants,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'

import { pidAlive } from '../../../shared/process-identity.ts'
import { createReadOnlyDatabaseAccess } from '../../../shared/read-only-database-access.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { refusal } from '../../../shared/refusal.ts'
import { ORCHESTRATOR_DATABASE_WRITE_ENV } from '../../../shared/state-directory.ts'
import { decideStoreAccess } from '../../../shared/store-access.ts'
import { classifyCaller } from '../caller-classification.ts'
import { RefusalError } from '../refusal-error.ts'
import type { SynchronousResult } from '../synchronous-result.ts'
import { appliedMigrationCompatibilities } from './applied-migration-compatibilities.ts'
import {
  contentionTableExists,
  insertContention,
  insertSlowStatementContention,
  writeRefusalRow,
} from './contention.ts'
import { DATABASE_SIDECAR_SUFFIXES } from './database-file-family.ts'
import {
  DATABASE_RESOLUTION,
  DB_PATH,
  existingDatabaseMigrationRefusal,
  implicitDatabaseCreationRefusal,
  legacyDatabaseRefusal,
  linkedWorktreeDatabaseInitializationMessage,
  linkedWorktreeMigrationAllowed,
  missingDatabaseMessage,
  sameStore,
} from './database-location.ts'
import { carryMachineIdentity } from './machine-identity-store.ts'
import {
  decideInFlightMigration,
  type InFlightMigrationCompatibility,
  inFlightAppliedMigrationCompatibility,
} from './migration-compatibility.ts'
import { activeMigrationDrain } from './migration-drain-state.ts'
import {
  decideMigrationWindow,
  MIGRATION_WINDOW_POLL_MS,
  MIGRATION_WINDOW_WAIT_MS,
} from './migration-window-decision.ts'
import { activeMigrationWindow } from './migration-window-state.ts'
import {
  applyMigrations,
  applyMigrationsBefore,
  type BeforeMigrationApply,
  migrationRefusal,
  readUserVersion,
  staleWriteRefusal,
  storeMigrationState,
} from './migrations.ts'
import { initializeDefaultLocalProject } from './project-register-store.ts'
import { callerIdentity, sessionId } from './session-identity.ts'
import { instrumentDatabase } from './slow-statements.ts'
import {
  cachedHandleWriteRefusal,
  LINKED_WORKTREE_WRITE_REFUSAL,
  persistentReadOnlyRefusal,
  type ReaderLifetime,
  readerOpenMode,
  restrictedStoreActor,
  type StoreActorFacts,
  type StoreOpenMode,
  storeWriteRefusal,
} from './store-actor.ts'
import { keepJournalSidecars } from './wal-persistence.ts'
import {
  beginWriteCommitEffects,
  discardWriteCommitEffects,
  flushWriteCommitEffects,
} from './write-commit-effects.ts'
import {
  isWriteProbeTable,
  staleWriteProbe,
  WRITE_PROBE_TABLE_PREFIX,
  writeProbeOwnerPid,
} from './write-probe.ts'

export const dbSourcePath = fileURLToPath(import.meta.url)

export {
  DATABASE_RESOLUTION,
  DB_PATH,
  runningOrchestratorRoot,
  sameStore,
} from './database-location.ts'
export { callerIdentity, sessionId }

let handle: Database | null = null
/** The open mode the cached process handle was opened with; a read-only handle cannot be written. */
let handleOpenMode: StoreOpenMode | null = null
let readOnlyHandle: Database | null = null
const databaseAccess = createReadOnlyDatabaseAccess()
let connectionWritable: boolean | null = null
let openedUserVersion: number | null = null
const noopSchemaReload = (): void => {}
let schemaReload: ((from: number, to: number) => void) | null = null
let schemaReloadRefusal: ((reason: string) => void) | null = null
let storeFenceReason: string | null = null
type OpenHook = (database: Database) => void
export type OpenHooks = {
  afterWritableOpen?: OpenHook[]
  afterInitialize?: OpenHook[]
  access?: (database: Database) => Database
  recordSessionPresent?: (database: Database) => boolean
}
let openHooks: OpenHooks | null = null
export function registerOpenHooks(hooks: OpenHooks): () => void {
  const previous = openHooks
  openHooks = hooks
  return () => {
    openHooks = previous
  }
}
function registeredOpenHooks(): OpenHooks {
  if (
    openHooks &&
    (openHooks.afterWritableOpen?.length || openHooks.afterInitialize?.length || openHooks.access)
  )
    return openHooks
  throw new RefusalError(
    refusal(
      'database.standard-hooks-unregistered',
      'refusing writable database open: standard store hooks are not registered; writable stores run evidence hygiene, liveness reaping, and workflow seeding',
      { kind: 'edit', text: 'call registerStandardHooks() before opening the store' },
    ),
  )
}
function requireOpenHooksForWritableMode(): void {
  if (!storeWritesRefused()) registeredOpenHooks()
}
function runOpenHooks(moment: 'afterWritableOpen' | 'afterInitialize', database: Database): void {
  for (const hook of registeredOpenHooks()[moment] ?? []) hook(database)
}
let resolvedStoreActorFacts: Omit<StoreActorFacts, 'brokerChannel'> | undefined

/** Gather caller facts on first use; the write-authority decision remains pure. */
function storeActorFacts(): Omit<StoreActorFacts, 'brokerChannel'> {
  const resolution = DATABASE_RESOLUTION()
  resolvedStoreActorFacts ??= {
    linkedWorktreeBinary: resolution.linkedWorktreeBinary,
    namedStoreOverride: resolution.method === 'BOTTEGA_ORCHESTRATOR_DB',
    namedStoreIsMainStore: sameStore(DB_PATH, resolution.mainStorePath),
    operatorWriteInsistence: process.env[ORCHESTRATOR_DATABASE_WRITE_ENV] === '1',
    workerCaller: classifyCaller(process.env).kind === 'worker',
  }
  return resolvedStoreActorFacts
}

/**
 * The worker's ask server is the one process that writes the store from a
 * worker-classified environment, because its question, message and gate rows ARE
 * the escalation channel. Its own entry point (orchestrator/src/ask) declares it
 * before it opens the store: a store opened read-only can never be written
 * through afterwards, and nothing here infers this channel from arguments or from
 * the environment.
 *
 * This restriction guards against an accidental worker write or migration — a
 * worker misreading the shared store as its own, or a schema change under a live
 * operator — and it assumes the caller does not set out to defeat it. It is not
 * the adversarial boundary; a same-uid process that detaches itself already has
 * the operator's power. The broker channel is exempt from the write refusal
 * alone: every migration entry still refuses a worker caller, this process
 * included.
 */
let storeBrokerChannel = false

export function declareStoreBrokerChannel(): void {
  storeBrokerChannel = true
}

function orchestratorStoreAccess(walOrShmSidecarPresent: boolean) {
  return decideStoreAccess({
    restrictedActor: restrictedStoreActor({
      ...storeActorFacts(),
      brokerChannel: storeBrokerChannel,
    }),
    storePathUnderTemporaryRoot: linkedWorktreeMigrationAllowed(DB_PATH),
    walOrShmSidecarPresent,
  })
}

/** Whether this process may write the store, or open it for writing at all. */
export function storeWritesRefused(): boolean {
  return orchestratorStoreAccess(false).writesRefused
}

let registeredStoreWriteProtected = false

export function databaseOpenMode(): 'read-write' | 'read-only restricted caller' {
  return storeWritesRefused() ? 'read-only restricted caller' : 'read-write'
}

/**
 * Open a caller-owned connection that SQLite itself will refuse to write through.
 * Without WAL sidecars it opens immutable, so it reads the store as of the open and never sees a later writer; a short-lived check tolerates that and a long-lived reader must not use it — the process handle takes plain read-only for exactly that reason (see openPersistentReadOnlyDatabase).
 */
export function openReadOnlyDatabase(path = DB_PATH): Database {
  if (path === DB_PATH) {
    const refusal = legacyDatabaseRefusal()
    if (refusal) throw new Error(refusal)
  }
  const sidecarsExist = existsSync(`${path}-wal`) || existsSync(`${path}-shm`)
  const access = decideStoreAccess({
    restrictedActor: true,
    storePathUnderTemporaryRoot: false,
    walOrShmSidecarPresent: sidecarsExist,
  })
  return openReadOnlyStore(path, access.openMode === 'read-only-immutable')
}

/**
 * Open a store read-only; immutable when it has no WAL sidecars. The immutable form is a URI,
 * which Bun's Linux SQLite accepts only with SQLITE_OPEN_URI passed explicitly.
 */
function openReadOnlyStore(path: string, immutable: boolean): Database {
  const database = !immutable
    ? new Database(path, { readonly: true })
    : new Database(
        `${pathToFileURL(path).href}?immutable=1`,
        constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
      )
  return sameStore(path, DB_PATH)
    ? instrumentDatabase(database, { recorder: recordSlowStatement })
    : database
}

function openOwnedWritableDatabase(path: string, options: { create: boolean }): Database {
  return instrumentDatabase(new Database(path, { readwrite: true, create: options.create }), {
    recorder: recordSlowStatement,
  })
}

function openUninstrumentedOwnedWritableDatabase(
  path: string,
  options: { create: boolean },
): Database {
  return new Database(path, { readwrite: true, create: options.create })
}

function recordSlowStatement(fingerprint: string, durationMs: number): void {
  tryWriteSlowStatementContention(fingerprint, durationMs)
}

/** Run one read command against a SQLite-enforced read-only process handle. */
export function withReadOnlyDatabaseAccess<T>(action: () => T): T {
  return databaseAccess.run(action)
}

/**
 * The process handle is this process's persistent reader, so it takes plain read-only: the
 * immutable snapshot (openReadOnlyStore's URI open) stays on the one-shot reader path. A
 * read-only WAL reader that cannot build its -shm sidecar opens and then fails on its first
 * read, so the reach is proved here and named in the refusal, rather than surfacing later as an
 * unexplained failure — and never by silently reading a snapshot.
 */
function openPersistentReadOnlyDatabase(path: string): Database {
  const storeDirectory = dirname(path)
  const walOrShmSidecarPresent = existsSync(`${path}-wal`) || existsSync(`${path}-shm`)
  let database: Database | null = null
  try {
    database = openReadOnlyStore(path, false)
    database.query('SELECT count(*) AS tables FROM sqlite_master').get()
    return database
  } catch (error) {
    database?.close()
    throw new Error(
      persistentReadOnlyRefusal({
        path,
        storeDirectory,
        walOrShmSidecarPresent,
        storeDirectoryWritable: storeDirectoryIsWritable(storeDirectory),
        failure: error instanceof Error ? error.message : String(error),
      }),
    )
  }
}

function storeDirectoryIsWritable(directory: string): boolean {
  try {
    accessSync(directory, fileConstants.W_OK)
    return true
  } catch {
    return false
  }
}

function commandReadOnlyDatabase(): Database {
  refuseStoreAfterCheckoutMove()
  if (readOnlyHandle) return refuseOrReloadStaleSchema(readOnlyHandle, false)
  const legacyRefusal = legacyDatabaseRefusal()
  if (legacyRefusal) throw new Error(legacyRefusal)
  if (!existsSync(DB_PATH)) throw new Error(missingDatabaseMessage())
  readOnlyHandle = openReadOnlyDatabase()
  readOnlyHandle.exec('PRAGMA busy_timeout = 15000; PRAGMA foreign_keys = ON;')
  const migrationWindow = migrationWindowRefusal(readOnlyHandle)
  if (migrationWindow.refusal) {
    readOnlyHandle.close()
    readOnlyHandle = null
    throw new Error(migrationWindow.refusal)
  }
  if (migrationWindow.waited) recordMigrationWindowWait(migrationWindow.waited, true)
  readOnlyHandle = openHooks?.access?.(readOnlyHandle) ?? readOnlyHandle
  return readOnlyHandle
}

/** Request the process connection for a mutation. */
export function writableDb(): Database {
  refuseStoreAfterCheckoutMove()
  return db(true)
}

/** Already-open writable handle, or null. Does not open a connection. */
function openWritableHandle(): Database | null {
  if (
    !handle ||
    storeWritesRefused() ||
    registeredStoreWriteProtected ||
    connectionWritable !== true
  ) {
    return null
  }
  return handle
}

/**
 * Ask SQLite whether this connection can commit a write. The answer is
 * process-wide because db() has one process-wide connection, and a failed
 * probe must not turn every read into another attempted write.
 */
function databaseWritable(d: Database): boolean {
  if (connectionWritable !== null) return connectionWritable
  const probe = `${WRITE_PROBE_TABLE_PREFIX}${process.pid}`
  try {
    // Committing the create matters: on WAL databases SQLite can prepare a
    // write transaction against a chmod-444 main file and fail only at commit.
    d.exec('BEGIN IMMEDIATE')
    try {
      d.exec(`CREATE TABLE IF NOT EXISTS "${probe}" (value INTEGER); DROP TABLE "${probe}"; COMMIT`)
    } catch (error) {
      try {
        d.exec('ROLLBACK')
      } catch {
        /* preserve the write-probe failure */
      }
      throw error
    }
    connectionWritable = true
    try {
      sweepWriteProbes(d)
    } catch {
      /* best effort: a later process retries stale probe cleanup */
    }
  } catch {
    connectionWritable = false
  }
  return connectionWritable
}

/** Drop probe tables whose numeric owner pid is no longer alive. */
function sweepWriteProbes(d: Database): void {
  const tables = d
    .query(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND substr(name, 1, ?) = ?`,
    )
    .all(WRITE_PROBE_TABLE_PREFIX.length, WRITE_PROBE_TABLE_PREFIX) as { name: string }[]
  const stale = tables.filter(({ name }) => {
    if (!isWriteProbeTable(name)) return false
    const ownerPid = writeProbeOwnerPid(name)
    return staleWriteProbe(name, process.pid, pidAlive(ownerPid))
  })
  if (stale.length === 0) return
  d.exec('BEGIN IMMEDIATE')
  try {
    for (const { name } of stale) d.exec(`DROP TABLE "${name}"`)
    d.exec('COMMIT')
  } catch (error) {
    try {
      d.exec('ROLLBACK')
    } catch {
      /* preserve the sweep failure */
    }
    throw error
  }
}

/**
 * Fixture-only: drop the process handle so the next db() opens whatever store
 * BOTTEGA_ORCHESTRATOR_DB names afresh. The test preload mints a new store per test and never
 * clears one, which needs the cached handle released between tests.
 */
export function closeDatabaseForFixture(): void {
  handle?.close()
  readOnlyHandle?.close()
  handle = null
  readOnlyHandle = null
  connectionWritable = null
  openedUserVersion = null
  handleOpenMode = null
  schemaReload = null
  schemaReloadRefusal = null
  storeFenceReason = null
}

/** Prevent this process from touching the store after it moved its own executable checkout. */
export function fenceStoreAfterCheckoutMove(reason: string): void {
  storeFenceReason = reason
}

/** Whether this process may no longer open the store after moving its executable checkout. */
export function isStoreFencedAfterCheckoutMove(): boolean {
  return storeFenceReason !== null
}

function refuseStoreAfterCheckoutMove(): void {
  if (storeFenceReason) {
    throw new Error(`orchestrator store is fenced after checkout move: ${storeFenceReason}`)
  }
}

/** Flush and release the process-owned store handle before a setup state-file rename. */
export function checkpointAndCloseDatabase(): void {
  if (handle) handle.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  closeDatabaseForFixture()
}

/** Long-lived processes (bottega mcp serve) reload instead of refusing a write after a migrate. */
export function enableSchemaReload(
  onReload: (from: number, to: number) => void = noopSchemaReload,
  onRefusal?: (reason: string) => void,
): void {
  schemaReload = onReload
  schemaReloadRefusal = onRefusal ?? null
}

/**
 * Enable the exec-style reload only when this process registered none. Recording a
 * command's evidence after its child migrated the store needs a reload, but replacing
 * the registration a long-lived process already made would drop that process's own
 * reload and refusal callbacks.
 */
export function enableSchemaReloadUnlessRegistered(): void {
  if (schemaReload) return
  enableSchemaReload()
}

function storeRangeCompatibility(
  d: Database,
  opened: number,
  store: number,
): InFlightMigrationCompatibility {
  return inFlightAppliedMigrationCompatibility(appliedMigrationCompatibilities(d), opened, store)
}

function refuseOrReloadStaleSchema(d: Database, forWrite: boolean): Database {
  if (handle && d !== handle) return d
  const actual = readUserVersion(d)
  const opened = openedUserVersion
  if (opened === null || actual === opened) return d
  if (schemaReload) {
    if (d.inTransaction) return d
    const from = opened
    const decision = decideInFlightMigration({
      processJournalVersion: from,
      storeVersion: actual,
      migrationCompatibility: storeRangeCompatibility(d, from, actual),
    })
    if (decision.action === 'fail') {
      schemaReloadRefusal?.(decision.reason)
      throw new Error(decision.reason)
    }
    openedUserVersion = actual
    schemaReload(from, actual)
    return d
  }
  if (!forWrite) return d
  throw new Error(
    staleWriteRefusal(
      actual,
      opened,
      `restart this process after ${PLATFORM_SLUG} machine update (or ${PLATFORM_SLUG} machine migrate when no runs are in flight)`,
    ),
  )
}

/**
 * The schema version this process opened and the store's current one, or null when
 * this process never opened the store. A child may migrate between them, so a
 * command that runs one compares the pair after that child exits.
 */
export function storeSchemaVersions(): { opened: number; store: number } | null {
  if (openedUserVersion === null || !handle) return null
  return { opened: openedUserVersion, store: readUserVersion(handle) }
}

/** Compatibility recorded by the store for migrations applied after this process opened it. */
export function storeInFlightMigrationCompatibility(): InFlightMigrationCompatibility | null {
  const versions = storeSchemaVersions()
  if (!versions || !handle) return null
  return storeRangeCompatibility(handle, versions.opened, versions.store)
}

/** The facts the process-handle open is given: the actor facts plus where the store sits. */
export type ProcessHandleFacts = StoreActorFacts & {
  /** Whether the store sits under OS temporary state, where any caller may write it. */
  storePathUnderTemporaryRoot: boolean
}

/** The process's one store handle, and the mode it was opened with. */
export type ProcessStoreHandle = { database: Database; openMode: StoreOpenMode }

/**
 * Open the process's store handle from gathered actor facts and a path. It probes the path
 * for journal sidecars itself and opens the connection, so it is exercised on a scratch store. A
 * persistent handle never takes the immutable snapshot — a long-lived reader must see every
 * later writer — and a store whose plain read-only open cannot be established is refused by
 * name rather than silently degraded.
 */
export function openProcessStoreHandle(
  facts: ProcessHandleFacts,
  path: string,
  lifetime: ReaderLifetime,
): ProcessStoreHandle {
  const access = decideStoreAccess({
    restrictedActor: restrictedStoreActor(facts),
    storePathUnderTemporaryRoot: facts.storePathUnderTemporaryRoot,
    walOrShmSidecarPresent: existsSync(`${path}-wal`) || existsSync(`${path}-shm`),
  })
  const openMode = readerOpenMode(lifetime, access.openMode)
  if (openMode === 'read-write') {
    return {
      database: openOwnedWritableDatabase(path, { create: false }),
      openMode,
    }
  }
  if (openMode === 'read-only-immutable') {
    return {
      database: openReadOnlyStore(path, true),
      openMode,
    }
  }
  return {
    database: openPersistentReadOnlyDatabase(path),
    openMode,
  }
}

export function db(writable = false): Database {
  if (databaseAccess.active()) {
    if (writable) {
      throw new RefusalError(
        refusal(
          'database.write-from-read-only-command',
          'refusing a write from a read-only command',
          {
            kind: 'edit',
            text: 'run the write from a command that opens the store writable, not from one registered read-only',
          },
        ),
      )
    }
    return commandReadOnlyDatabase()
  }
  return defaultDatabase(writable)
}

function defaultDatabase(writable: boolean): Database {
  refuseStoreAfterCheckoutMove()
  if (writable && storeWritesRefused())
    throw new Error(storeWriteRefusal(storeActorFacts().workerCaller))
  if (handle) {
    if (writable && registeredStoreWriteProtected) throw new Error(LINKED_WORKTREE_WRITE_REFUSAL)
    const cachedRefusal = cachedHandleWriteRefusal(handleOpenMode, writable, DB_PATH)
    if (cachedRefusal) throw new Error(cachedRefusal)
    return refuseOrReloadStaleSchema(handle, writable)
  }
  const legacyRefusal = legacyDatabaseRefusal()
  if (legacyRefusal) throw new Error(legacyRefusal)
  ensureDatabase()
  requireOpenHooksForWritableMode()
  const processStore = openProcessStoreHandle(
    {
      ...storeActorFacts(),
      brokerChannel: storeBrokerChannel,
      storePathUnderTemporaryRoot: linkedWorktreeMigrationAllowed(DB_PATH),
    },
    DB_PATH,
    'persistent',
  )
  const { database: d, openMode } = processStore
  // Several `bottega run start` processes write concurrently during a fan-out. Without a
  // busy timeout SQLite fails the moment it finds the file locked rather than
  // waiting its turn, so a parallel launch loses most of its rows — the record
  // of the very runs it was launching.
  // wal_autocheckpoint defaults to 1000 pages, roughly 4MB. Nothing here writes
  // anywhere near that in a session, so the default never fires: the log was
  // measured at 1.4MB against an 80KB database, all of it uncheckpointed. A
  // lower threshold folds pages back in as they accumulate, and the size limit
  // lets the file shrink again once a checkpoint can restart it — a long-lived
  // process holds a connection open for hours, and a long-lived reader blocks
  // truncation but not the limit taking effect afterwards.
  d.exec('PRAGMA busy_timeout = 15000; PRAGMA foreign_keys = ON;')
  if (openMode === 'read-write') keepJournalSidecars(d)
  const migrationWindow = migrationWindowRefusal(d)
  if (migrationWindow.refusal) refuseOpenMigration(d, migrationWindow.refusal)
  const accessed = finishDefaultDatabaseOpen(d, openMode, writable)
  if (migrationWindow.waited) recordMigrationWindowWait(migrationWindow.waited)
  return accessed
}

function refuseOpenMigration(d: Database, refused: string): never {
  try {
    if (contentionTableExists(d) && !storeWritesRefused()) {
      writeTransaction(
        () =>
          insertContention(d, {
            resourceKind: 'store',
            resourceKey: DB_PATH,
            eventKind: 'refusal',
            cause: refused,
          }),
        d,
      )
    }
  } catch {
    /* still refuse; recording must not replace the refusal */
  }
  d.close()
  throw new Error(refused)
}

type MigrationWindowWait = { migration: string; pid: number; durationMs: number }
function activeStoreMigrationWindow(
  d: Database,
  behind: boolean,
): { migration: string; pid: number; liveness: 'live' | 'unknown' } | null {
  if (!behind) return null
  const window = activeMigrationWindow(d)
  if (window) {
    return {
      migration: window.marker.migration,
      pid: window.marker.pid,
      liveness: window.liveness.state,
    }
  }
  const drain = activeMigrationDrain(d)
  if (drain?.marker.phase !== 'migrating') return null
  return {
    migration: drain.marker.migration,
    pid: drain.marker.pid,
    liveness: drain.liveness.state,
  }
}

/** Wait out the bounded window in which a live migrator owns a behind store. */
function migrationWindowRefusal(d: Database): {
  refusal: string | null
  waited: MigrationWindowWait | null
} {
  const started = Date.now()
  let waitedOn: Omit<MigrationWindowWait, 'durationMs'> | null = null
  for (;;) {
    const refusal = migrationRefusal(d)
    const behind = refusal !== null && storeMigrationState(d) === 'behind'
    const active = activeStoreMigrationWindow(d, behind)
    const elapsedMs = Date.now() - started
    const decision = decideMigrationWindow({
      behind,
      refusal,
      holder: active
        ? {
            pid: active.pid,
            liveness: active.liveness,
          }
        : null,
      elapsedMs,
    })
    if (decision.action === 'open') {
      return {
        refusal: null,
        waited: waitedOn ? { ...waitedOn, durationMs: elapsedMs } : null,
      }
    }
    if (decision.action === 'refuse') return { refusal: decision.message, waited: null }
    waitedOn = { migration: active!.migration, pid: active!.pid }
    Bun.sleepSync(Math.min(MIGRATION_WINDOW_POLL_MS, MIGRATION_WINDOW_WAIT_MS - elapsedMs))
  }
}

function recordMigrationWindowWait(waited: MigrationWindowWait, oneShot = false): void {
  tryWriteContention(
    {
      resourceKind: 'store',
      resourceKey: 'migration-window',
      eventKind: 'wait',
      durationMs: waited.durationMs,
      cause: `waited for migration ${waited.migration} held by pid ${waited.pid}`,
    },
    oneShot ? { busyTimeoutMs: 0 } : undefined,
  )
}

function awaitMigrationWindowForMigrationWinner(database: Database): void {
  const migrationWindow = migrationWindowRefusal(database)
  if (migrationWindow.refusal) throw new Error(migrationWindow.refusal)
  if (migrationWindow.waited) recordMigrationWindowWait(migrationWindow.waited, true)
}

/** Whether this is a linked-worktree binary pointed at the registered store without insistence. */
function registeredStoreProtected(d: Database): boolean {
  const registered = d.query('SELECT path FROM project WHERE name = ?').get(PLATFORM_SLUG) as {
    path: string
  } | null
  const resolution = DATABASE_RESOLUTION()
  resolution.registeredPath = registered ? resolution.mainStorePath : null
  return Boolean(
    resolution.linkedWorktreeBinary &&
      resolution.registeredPath &&
      sameStore(resolution.registeredPath, DB_PATH) &&
      process.env[ORCHESTRATOR_DATABASE_WRITE_ENV] !== '1',
  )
}

function finishDefaultDatabaseOpen(
  d: Database,
  openMode: StoreOpenMode,
  writable: boolean,
): Database {
  registeredStoreWriteProtected = registeredStoreProtected(d)
  if (!storeWritesRefused() && !registeredStoreWriteProtected && databaseWritable(d)) {
    d.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA wal_autocheckpoint = 100;
      PRAGMA journal_size_limit = 1048576;
    `)
    seedProjects(d)
  }
  handle = d
  handleOpenMode = openMode
  openedUserVersion = readUserVersion(d)
  if (connectionWritable) runOpenHooks('afterWritableOpen', d)
  if (writable && registeredStoreWriteProtected) throw new Error(LINKED_WORKTREE_WRITE_REFUSAL)
  handle = openHooks?.access?.(d) ?? d
  return handle
}

export type LiveRun = {
  recordId: string
  rootRecordId: string
  project: string | null
  worktree: string | null
}

export function liveRuns(database: Database = db()): LiveRun[] {
  return database
    .query(
      `SELECT run.record_id recordId,
              COALESCE(run.parent_run_record_id,run.record_id) rootRecordId,
              COALESCE(run.repo,project.name) project,
              run.worktree
         FROM run LEFT JOIN project ON project.record_id=run.project_record_id
        WHERE run.status IN ('running','asking')`,
    )
    .all() as LiveRun[]
}

/** Open the only sanctioned multi-statement write transaction. */
export function writeTransaction<T extends SynchronousResult>(
  fn: () => T,
  database: Database = db(true),
): T {
  refuseStoreAfterCheckoutMove()
  const conn = refuseOrReloadStaleSchema(database, true)
  // A nested call keeps its savepoint so a caught inner failure still rolls back its own writes.
  if (!beginWriteCommitEffects(conn)) return conn.transaction(fn).immediate()
  // Migration application owns its surrounding transaction, so effects there
  // keep their pre-queue behavior instead of waiting on a commit this helper cannot observe.
  if (conn.inTransaction) {
    discardWriteCommitEffects(conn)
    return conn.transaction(fn).immediate()
  }

  let result: T
  try {
    result = conn.transaction(fn).immediate()
  } catch (error) {
    discardWriteCommitEffects(conn)
    throw error
  }
  flushWriteCommitEffects(conn)
  return result
}

/** Mint the install identity only on a database lifecycle path already authorized to write. */
export function ensureMachineIdentity(database: Database): void {
  carryMachineIdentity(database, (fn) => writeTransaction(fn, database))
}

/** Runs a guarded one-shot contention write and may throw; callers keep it best-effort. */
function writeOneShotContention(write: (database: Database) => void): void {
  if (storeWritesRefused() || registeredStoreWriteProtected) return
  const database = openUninstrumentedOwnedWritableDatabase(DB_PATH, { create: false })
  try {
    database.exec('PRAGMA busy_timeout = 0; PRAGMA foreign_keys = ON')
    keepJournalSidecars(database)
    // The one-shot connection sits outside writeTransaction's stale-schema
    // guard, so it checks the same invariant itself: a process writes only
    // the schema version it opened.
    const opened = openedUserVersion
    if (opened !== null && readUserVersion(database) !== opened) return
    if (!contentionTableExists(database)) return
    writeTransaction(() => write(database), database)
  } finally {
    database.close()
  }
}

/**
 * Commit one write on its own connection that runs no open hooks: the single exception a read-only
 * command makes, leaving the rest of the store as it found it.
 */
export function writeOnOneShotConnection(write: (database: Database) => void): void {
  refuseStoreAfterCheckoutMove()
  if (storeWritesRefused()) throw new Error(storeWriteRefusal(storeActorFacts().workerCaller))
  const database = openOwnedWritableDatabase(DB_PATH, { create: false })
  try {
    database.exec('PRAGMA busy_timeout = 15000; PRAGMA foreign_keys = ON')
    keepJournalSidecars(database)
    if (registeredStoreProtected(database)) throw new Error(LINKED_WORKTREE_WRITE_REFUSAL)
    const refused = migrationRefusal(database)
    if (refused) throw new Error(refused)
    writeTransaction(() => write(database), database)
  } finally {
    database.close()
  }
}

/** Best-effort contention insert; never throws. busyTimeoutMs 0 uses a one-shot connection. */
export function tryWriteContention(
  row: import('./contention.ts').ContentionWrite,
  opts?: { busyTimeoutMs?: number },
): void {
  try {
    if (storeWritesRefused() || registeredStoreWriteProtected) return
    if (opts?.busyTimeoutMs === 0) {
      writeOneShotContention((database) => insertContention(database, row))
      return
    }
    const d = openWritableHandle()
    if (!d || !contentionTableExists(d)) return
    writeTransaction(() => insertContention(d, row), d)
  } catch {
    /* CONSTRAINTS: recording must not change lock, landing or detector behavior */
  }
}

/** Counts one refused write without waiting for the store; it never replaces the refusal. */
export function countWriteRefusal(code: string): void {
  tryWriteContention(writeRefusalRow(code), { busyTimeoutMs: 0 })
}

/** Best-effort hourly slow-statement bucket update with the same one-shot lock discipline. */
function tryWriteSlowStatementContention(fingerprint: string, durationMs: number): void {
  try {
    writeOneShotContention((database) =>
      insertSlowStatementContention(database, fingerprint, durationMs),
    )
  } catch {
    /* Recording must not change statement behavior. */
  }
}

/** Ensure an ordinary store-needing command has a current, authorized store. */
export function ensureDatabase(): string {
  const legacyRefusal = legacyDatabaseRefusal()
  if (legacyRefusal) throw new Error(legacyRefusal)
  if (existsSync(DB_PATH)) return DB_PATH
  migrateDatabase()
  return DB_PATH
}

/** Explicit, idempotent alias for ensuring the orchestrator database exists. */
export function initializeDatabase(): string {
  return ensureDatabase()
}

function removeDatabaseFiles(path: string): void {
  for (const suffix of DATABASE_SIDECAR_SUFFIXES) rmSync(`${path}${suffix}`, { force: true })
}

/**
 * Build a new store under a private same-directory name, then publish its main
 * file with an atomic hard link. link(2) never replaces an existing path, so a
 * concurrent creator either publishes the whole closed store or loses without
 * gaining authority to remove the winner's files.
 */
export function createDatabasePrivately<T>(
  path: string,
  initialize: (database: Database) => T,
): { published: boolean; result: T } {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.create-${process.pid}-${randomUUID()}.tmp`
  let database: Database | null = openOwnedWritableDatabase(temporary, { create: true })
  try {
    database.exec('PRAGMA busy_timeout = 15000; PRAGMA foreign_keys = ON;')
    keepJournalSidecars(database)
    const result = initialize(database)
    database.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    database.close()
    database = null
    try {
      linkSync(temporary, path)
      return { published: true, result }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      return { published: false, result }
    }
  } finally {
    try {
      database?.close()
    } finally {
      removeDatabaseFiles(temporary)
    }
  }
}

/** Seed the project register once from paths already recorded in run history. */
function seedProjects(d: Database): void {
  const { n } = d.query('SELECT COUNT(*) AS n FROM project').get() as {
    n: number
  }
  if (n > 0) return
  const rows = d
    .query(
      `SELECT repo, cwd FROM run r
      WHERE project_record_id IS NOT NULL AND cwd IS NOT NULL
        AND number = (SELECT MAX(number) FROM run x
                       WHERE x.project_record_id = r.project_record_id AND x.cwd IS NOT NULL)`,
    )
    .all() as { repo: string; cwd: string }[]
  for (const { repo, cwd } of rows) {
    const parts = cwd.split('/')
    const at = parts.indexOf(repo)
    const path = at === -1 ? cwd : parts.slice(0, at + 1).join('/')
    try {
      d.query(
        `INSERT INTO project (record_id, name, path, stack, canon, settings) VALUES (?,?,?,?,1,'{}')
         ON CONFLICT(name) DO NOTHING`,
      ).run(newRecordId(), repo, path, null)
    } catch {
      /* one malformed historical row does not block the remaining seed */
    }
  }
}

const NEW_STORE_SEED_MARKER = 'new_store_seed_pending'

function markNewStoreForSeeding(database: Database): void {
  database
    .query('INSERT OR REPLACE INTO schema_meta(key,value) VALUES (?,?)')
    .run(NEW_STORE_SEED_MARKER, '1')
}

function hasNewStoreSeedMarker(database: Database): boolean {
  return Boolean(
    database
      .query<{ value: string }, [string]>('SELECT value FROM schema_meta WHERE key=?')
      .get(NEW_STORE_SEED_MARKER),
  )
}

export function seedCurrentProjectSchema(
  database: Database,
  seedPending: boolean,
  sessionPresent?: boolean,
): void {
  let recordSessionPresent = sessionPresent ?? false
  if (seedPending && sessionPresent === undefined) {
    try {
      recordSessionPresent = openHooks?.recordSessionPresent?.(database) ?? false
    } catch {
      recordSessionPresent = false
    }
  }
  initializeDefaultLocalProject(database, seedPending, recordSessionPresent)
  seedProjects(database)
  if (seedPending) database.query('DELETE FROM schema_meta WHERE key=?').run(NEW_STORE_SEED_MARKER)
}

/** Main-checkout binary only: apply pending, ordered Drizzle migrations. */
export function migrateDatabase(
  input: { beforeMigration?: string; beforeApply?: BeforeMigrationApply } = {},
): {
  path: string
  versions: string[]
  created: boolean
} {
  const legacyRefusal = legacyDatabaseRefusal()
  if (legacyRefusal) throw new Error(legacyRefusal)
  const create = !existsSync(DB_PATH)
  const creationRefusal = create
    ? implicitDatabaseCreationRefusal(
        DATABASE_RESOLUTION(),
        DB_PATH,
        storeActorFacts().workerCaller,
      )
    : null
  if (creationRefusal) throw new Error(creationRefusal)
  const existingRefusal = !create ? migrationAuthorityRefusal() : null
  if (existingRefusal) throw new Error(existingRefusal)
  registeredOpenHooks()
  if (create) {
    const created = createDatabasePrivately(DB_PATH, (database) => {
      const versions = input.beforeMigration
        ? applyMigrationsBefore(database, input.beforeMigration)
        : applyMigrations(database, undefined, input.beforeApply)
      // Seeding and hygiene assume the current schema, so a partial migration skips them.
      writeTransaction(() => {
        markNewStoreForSeeding(database)
        if (!input.beforeMigration) seedCurrentProjectSchema(database, true)
      }, database)
      if (!input.beforeMigration) runOpenHooks('afterInitialize', database)
      return versions
    })
    if (!created.published) {
      // The winning creator published only after checkpointing and closing.
      // Opening it here makes the losing attempt observe that complete store
      // before reporting successful initialization to its caller.
      const winner = openOwnedWritableDatabase(DB_PATH, { create: false })
      try {
        winner.exec('PRAGMA busy_timeout = 15000; PRAGMA foreign_keys = ON;')
        keepJournalSidecars(winner)
        awaitMigrationWindowForMigrationWinner(winner)
      } finally {
        winner.close()
      }
    }
    return { path: DB_PATH, versions: created.result, created: true }
  }
  const d = openOwnedWritableDatabase(DB_PATH, { create: false })
  try {
    d.exec('PRAGMA busy_timeout = 15000; PRAGMA foreign_keys = ON;')
    keepJournalSidecars(d)
    const versions = input.beforeMigration
      ? applyMigrationsBefore(d, input.beforeMigration)
      : applyMigrations(d, undefined, input.beforeApply)
    if (!input.beforeMigration) {
      writeTransaction(() => seedCurrentProjectSchema(d, hasNewStoreSeedMarker(d)), d)
      runOpenHooks('afterInitialize', d)
    }
    return { path: DB_PATH, versions, created: false }
  } finally {
    d.close()
  }
}

/**
 * The one migration authority decision for this process: the worker fact this adapter gathered
 * goes in, and the pure decision in database-location.ts names the refusal. Every migration
 * entry routes through here — the migrate command, the machine update, and the step handles
 * below — so the rule is defined once and reads one fact, gathered once.
 */
export function migrationAuthorityRefusal(): string | null {
  return existingDatabaseMigrationRefusal(DATABASE_RESOLUTION(), storeActorFacts().workerCaller)
}

/** A restricted caller does not migrate the store: its schema belongs to the operator. */
function refuseStoreMigrationFromRestrictedCaller(): void {
  const refusal = migrationAuthorityRefusal()
  if (refusal) throw new Error(refusal)
}

/** Give machine migrate a handle while the store is intentionally mid-journal. */
export async function withDatabaseForMigrationStep<T>(
  action: (database: Database) => Promise<T>,
): Promise<T> {
  refuseStoreMigrationFromRestrictedCaller()
  const database = openOwnedWritableDatabase(DB_PATH, { create: false })
  try {
    database.exec('PRAGMA busy_timeout = 15000; PRAGMA foreign_keys = ON;')
    keepJournalSidecars(database)
    return await action(database)
  } finally {
    database.close()
  }
}

/** Give a synchronous migration adapter a handle while the store is intentionally mid-journal. */
export function withSynchronousDatabaseForMigrationStep<T>(action: (database: Database) => T): T {
  refuseStoreMigrationFromRestrictedCaller()
  const database = openOwnedWritableDatabase(DB_PATH, { create: false })
  try {
    database.exec('PRAGMA busy_timeout = 15000; PRAGMA foreign_keys = ON;')
    keepJournalSidecars(database)
    return action(database)
  } finally {
    database.close()
  }
}

function openFencedReadOnlyDatabase(path: string): Database {
  refuseStoreAfterCheckoutMove()
  const database = openReadOnlyDatabase(path)
  try {
    database.exec('PRAGMA busy_timeout = 15000; PRAGMA foreign_keys = ON;')
    const migrationWindow = migrationWindowRefusal(database)
    if (migrationWindow.refusal) throw new Error(migrationWindow.refusal)
    if (migrationWindow.waited) recordMigrationWindowWait(migrationWindow.waited, true)
    return database
  } catch (cause) {
    database.close()
    throw cause
  }
}

/** Give a synchronous diagnostic a short-lived, SQLite-enforced read-only handle. */
export function withSynchronousReadOnlyDatabase<T>(
  action: (database: Database) => T,
  path = DB_PATH,
): T {
  const database = openFencedReadOnlyDatabase(path)
  try {
    return action(database)
  } finally {
    database.close()
  }
}

/** Give an asynchronous diagnostic a short-lived, SQLite-enforced read-only handle. */
export async function withReadOnlyDatabase<T>(
  action: (database: Database) => Promise<T>,
  path = DB_PATH,
): Promise<T> {
  const database = openFencedReadOnlyDatabase(path)
  try {
    return await action(database)
  } finally {
    database.close()
  }
}

/** One-time maintenance pass for roots whose original caller prompt remains on disk. */
export function backfillSpecSha(): { updated: number; missing: number } {
  if (DATABASE_RESOLUTION().linkedWorktreeBinary && !linkedWorktreeMigrationAllowed(DB_PATH))
    throw new Error(linkedWorktreeDatabaseInitializationMessage())
  const database = writableDb()
  const roots = database
    .query(
      `SELECT record_id, prompt_path FROM run
      WHERE parent_run_record_id IS NULL AND spec_sha IS NULL AND prompt_path IS NOT NULL`,
    )
    .all() as { record_id: string; prompt_path: string }[]
  let updated = 0
  let missing = 0
  writeTransaction(() => {
    for (const root of roots) {
      if (!existsSync(root.prompt_path)) {
        missing++
        continue
      }
      const prompt = readFileSync(root.prompt_path)
      const specSha = createHash('sha256').update(prompt).digest('hex').slice(0, 16)
      updated += database
        .query('UPDATE run SET spec_sha=? WHERE record_id=? AND spec_sha IS NULL')
        .run(specSha, root.record_id).changes
    }
  }, database)
  return { updated, missing }
}

export const nowIso = () => new Date().toISOString()

/** Stamp once at the CLI boundary; heartbeat failure must never break a read. */
export function recordSessionSeen(
  sid: string | null = sessionId(),
  at = nowIso(),
  ancestry?: { chain: unknown; confirmedAt: string },
  database?: Database,
): void {
  if (!sid) return
  const d = database ?? db()
  if (!database && !connectionWritable) return
  try {
    d.query(
      `INSERT INTO session_seen
       (session_id,last_seen,ancestor_chain,ancestor_confirmed_at) VALUES (?,?,?,?)
       ON CONFLICT(session_id) DO UPDATE SET
         last_seen=excluded.last_seen,
         ancestor_chain=COALESCE(excluded.ancestor_chain,session_seen.ancestor_chain),
         ancestor_confirmed_at=COALESCE(
           excluded.ancestor_confirmed_at,
           session_seen.ancestor_confirmed_at
         )`,
    ).run(sid, at, ancestry ? JSON.stringify(ancestry.chain) : null, ancestry?.confirmedAt ?? null)
  } catch {
    // Liveness is a convenience signal. A failed stamp cannot break a command.
  }
}

/** Expire the machine heartbeat after a clean session close-out has been swept. */
export function expireSessionSeen(sid: string, database: Database = writableDb()): number {
  return database.query('DELETE FROM session_seen WHERE session_id=?').run(sid).changes
}

/**
 * What "unscored" means, in one place.
 *
 * A run is owed a judgment only if it produced an answer somebody could read:
 * it succeeded, it is not a calibration probe, and nobody has judged it. A
 * failed run is not owed one — failing is already an implicit `delivery=none` —
 * and neither is a run still in flight.
 *
 * `bottega machine doctor` and the dashboard card each subtracted a total score count from
 * a total run count instead, which counts probes, in-flight runs, failures and
 * abandoned rows as debt. They reported 28 unscored where `bottega score pending` — the
 * command that actually tells you what to do about it — reported none.
 */
/**
 * `parent_run_record_id IS NULL` is what keeps a conversation one thing to judge.
 *
 * A worker that asks two questions produces three rows, and only the first is
 * the unit of work — the other two are turns inside it. Asking for a verdict on
 * each would demand three judgments for one implementation, and would let an
 * agent reach the routing threshold by being inquisitive rather than by being
 * good. The root row carries the chain's outcome (see the roll-up in run.ts
 * and rollUpRootAndEnqueue), so scoring the root scores the whole thing.
 */
