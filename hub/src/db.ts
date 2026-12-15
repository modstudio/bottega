import { constants, Database } from 'bun:sqlite'
import { existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { FROZEN_STATE_NAMES, PLATFORM_NAME, PLATFORM_SLUG } from '../../shared/brand.ts'
import { classifyCaller } from '../../shared/caller-classification.ts'
import {
  type DatabaseLockRefusalFacts,
  databaseLockHolder,
} from '../../shared/database-lock-refusal.ts'
import { embeddedDistributionManifest } from '../../shared/embedded-assets.ts'
import { mainCheckoutOf, matchingDeclaredMainCheckout } from '../../shared/git.ts'
import { installRoot, isAuthorizedPlatformInstallation } from '../../shared/install-root.ts'
import { machineId, storedMachineId } from '../../shared/machine-config.ts'
import type { QuestionIdentity, WorkflowCursorIdentityRow } from '../../shared/orch-contract.ts'
import { processCommandLine } from '../../shared/process-identity.ts'
import { createReadOnlyDatabaseAccess } from '../../shared/read-only-database-access.ts'
import { refusal, renderRefusal } from '../../shared/refusal.ts'
import {
  legacyStoreRefusal,
  realPathForPotentialPath,
  resolveHubDatabase,
  resolveStatePaths,
  type StateEnvironment,
  temporaryStateStoreMigrationAllowed,
} from '../../shared/state-directory.ts'
import { decideStoreAccess, type StoreAccessDecision } from '../../shared/store-access.ts'
import { sampleWalWriteLock, type WalWriteLockSampleResult } from '../../shared/store-write-lock.ts'
import { assertTestHubDatabasePath } from '../../shared/test-hub-database.ts'
import {
  applyMigrations,
  migrationRefusal,
  pendingMigrationTags,
  readUserVersion,
  staleWriteRefusal,
} from './migrations.ts'
import { forgetWriteHoldMeasurement, measureFinishedWrite } from './write-hold-measurement.ts'

export type { Project } from './projects.ts'

const checkout = installRoot()
type HubRuntime = {
  mainCheckout: string | null
  linkedCheckout: boolean
  livePath: string
  legacyPath: string | null
  authorized: boolean
}

export function resolveHubRuntime(
  checkoutPath: string,
  env: StateEnvironment,
  discoverCheckout: (path: string) => string | null = mainCheckoutOf,
): HubRuntime {
  const embedded = embeddedDistributionManifest() !== null
  const mainCheckout = embedded
    ? null
    : (matchingDeclaredMainCheckout(checkoutPath, env.BOTTEGA_MAIN_CHECKOUT) ??
      discoverCheckout(checkoutPath))
  return {
    mainCheckout,
    linkedCheckout: Boolean(mainCheckout && resolve(mainCheckout) !== resolve(checkoutPath)),
    livePath: resolveHubDatabase(env),
    legacyPath: mainCheckout ? join(mainCheckout, 'hub', FROZEN_STATE_NAMES.hubDatabase) : null,
    authorized: isAuthorizedPlatformInstallation(
      checkoutPath,
      env,
      Boolean(mainCheckout && resolve(mainCheckout) === resolve(checkoutPath)),
    ),
  }
}
let resolvedRuntime: HubRuntime | undefined

function hubRuntime(): HubRuntime {
  resolvedRuntime ??= resolveHubRuntime(checkout, process.env)
  return resolvedRuntime
}

export const DB_PATH = resolveHubDatabase(process.env)

export const NON_INSTALLATION_STORE_DELIVERY_REASON =
  'hosted delivery is off because this store is not the installation store'

/** Decide whether a production opener must ask the test-store safety question. */
export function testStoreQuestionApplies(nodeEnvironment: string | undefined): boolean {
  return nodeEnvironment === 'test'
}

/** Apply the test-store question only when a production opener is running under the test runtime. */
export function assertTestHubDatabasePathForTestProcess(): void {
  if (testStoreQuestionApplies(process.env.NODE_ENV)) assertTestHubDatabasePath()
}

/** Decide hosted delivery from already-resolved store identities. */
export function hostedDeliveryAllowed(
  openStoreRealPath: string,
  installationStoreRealPath: string,
): boolean {
  return openStoreRealPath === installationStoreRealPath
}

/** Name why this process's open store may not deliver to the hosted record. */
export function hostedDeliveryRefusal(
  openStorePath = DB_PATH,
  installationStorePath = resolveStatePaths(process.env).hubDatabase,
): string | null {
  const allowed = hostedDeliveryAllowed(
    realPathForPotentialPath(openStorePath),
    realPathForPotentialPath(installationStorePath),
  )
  return allowed ? null : `${NON_INSTALLATION_STORE_DELIVERY_REASON}: ${openStorePath}`
}

function restrictedActorWriteRefusal(): string {
  return (
    'refusing to write hub rows to the shared store from a worker, linked worktree, or borrowed clone\n' +
    'invariant: A restricted process reads the shared hub store and never writes or migrates it.\n' +
    `cleared by: run the command as an operator from the main checkout, or set BOTTEGA_HUB_DB to a scratch copy under the OS temporary directory (${resolve(tmpdir())})`
  )
}

/** Gather hub-specific path and caller facts for the shared store-access decision. */
export function hubStoreAccess(
  restrictedActor: boolean,
  path: string,
  temporaryDirectory = tmpdir(),
  walOrShmSidecarPresent = existsSync(`${path}-wal`) || existsSync(`${path}-shm`),
): StoreAccessDecision {
  return decideStoreAccess({
    restrictedActor,
    storePathUnderTemporaryRoot: temporaryStateStoreMigrationAllowed(
      realPathForPotentialPath(path),
      realPathForPotentialPath(temporaryDirectory),
    ),
    walOrShmSidecarPresent,
  })
}

/** Choose the store whose write permission a transaction must judge. */
export function hubWriteStorePath(
  databaseFilename: string | undefined,
  liveStorePath: string,
): string | null {
  if (databaseFilename === '' || databaseFilename === ':memory:') return null
  return databaseFilename ?? liveStorePath
}

function restrictedHubActor(): boolean {
  return hubRuntime().linkedCheckout || classifyCaller(process.env).kind === 'worker'
}

function assertHubStoreWritable(database?: Database): void {
  const storePath = hubWriteStorePath(database?.filename, DB_PATH)
  if (storePath !== null && hubStoreAccess(restrictedHubActor(), storePath).writesRefused)
    throw new Error(restrictedActorWriteRefusal())
}

function legacyDatabaseRefusal(): string | null {
  const { legacyPath } = hubRuntime()
  if (process.env.BOTTEGA_HUB_DB || !legacyPath) return null
  return legacyStoreRefusal(
    {
      store: existsSync(legacyPath),
      wal: existsSync(`${legacyPath}-wal`),
      shm: existsSync(`${legacyPath}-shm`),
      journal: existsSync(`${legacyPath}-journal`),
      destinationStore: existsSync(DB_PATH),
    },
    {
      legacyStore: legacyPath,
      destinationStore: DB_PATH,
    },
  )
}

function authorizedHubInstallation(): boolean {
  return hubRuntime().authorized
}

export function missingHubDatabaseMessage(path = DB_PATH): string {
  return (
    `hub database does not exist: ${path}\n` +
    'invariant: An absent BOTTEGA_HUB_DB path is a mistake, not a request to create a store.\n' +
    'cleared by: unset BOTTEGA_HUB_DB to use the installation store, or name an existing database'
  )
}

export function implicitHubDatabaseCreationRefusal(
  explicitPath: boolean,
  authorized: boolean,
  linked = hubRuntime().linkedCheckout,
  path = DB_PATH,
): string | null {
  if (explicitPath) return missingHubDatabaseMessage(path)
  const scratchAllowed = temporaryStateStoreMigrationAllowed(
    realPathForPotentialPath(path),
    realPathForPotentialPath(tmpdir()),
  )
  if (linked && scratchAllowed) return null
  if (linked) {
    return (
      `refusing to initialize the hub store from a linked worktree: ${path}\n` +
      'invariant: A linked-worktree binary does not create the shared hub store.\n' +
      'cleared by: run the command from the main checkout'
    )
  }
  return authorized ? null : unauthorizedHubMigrationMessage(path)
}

/** Decide whether an existing default store may be migrated. */
export function existingDefaultStoreMigrationRefusal(
  explicitPath: boolean,
  authorized: boolean,
  path = DB_PATH,
  linked = hubRuntime().linkedCheckout,
): string | null {
  if (
    linked &&
    temporaryStateStoreMigrationAllowed(
      realPathForPotentialPath(path),
      realPathForPotentialPath(tmpdir()),
    )
  ) {
    return null
  }
  return explicitPath || authorized ? null : unauthorizedHubMigrationMessage(path)
}

let handle: Database | null = null
let readOnlyHandle: Database | null = null
const databaseAccess = createReadOnlyDatabaseAccess()
let openedUserVersion: number | null = null
let schemaReload: ((from: number, to: number) => void) | null = null
const writeDepth = new WeakMap<Database, number>()
export const dbSourcePath = fileURLToPath(import.meta.url)

/** Ensure an ordinary store-needing command has a current, authorized store. */
export function requireDatabase(): void {
  const legacyRefusal = legacyDatabaseRefusal()
  if (legacyRefusal) throw new Error(legacyRefusal)
  if (existsSync(DB_PATH)) return
  migrateDatabase()
}

export function closeDatabaseForFixture(): void {
  if (handle) forgetWriteHoldMeasurement(handle)
  handle?.close()
  readOnlyHandle?.close()
  handle = null
  readOnlyHandle = null
  openedUserVersion = null
  schemaReload = null
}

/** Long-lived processes (bottega dashboard start) reload instead of refusing a write after a migrate. */
export function enableSchemaReload(onReload: (from: number, to: number) => void): void {
  schemaReload = onReload
}

function refuseOrReloadStaleSchema(d: Database, forWrite: boolean): Database {
  if (handle && d !== handle) return d
  const actual = readUserVersion(d)
  const opened = openedUserVersion
  if (opened === null || actual === opened) return d
  if (schemaReload) {
    const from = opened
    handle?.close()
    handle = null
    openedUserVersion = null
    schemaReload(from, actual)
    return db()
  }
  if (!forWrite) return d
  throw new Error(
    staleWriteRefusal(
      actual,
      opened,
      `restart this process after ${PLATFORM_SLUG} machine migrate`,
    ),
  )
}

/**
 * Open the hub store read-only; immutable when it has no WAL sidecars. The immutable form is a
 * URI, which Bun's Linux SQLite accepts only with SQLITE_OPEN_URI passed explicitly.
 */
function openReadOnlyHubStore(immutable: boolean): Database {
  if (!immutable) return new Database(DB_PATH, { readonly: true })
  return new Database(
    `${pathToFileURL(DB_PATH).href}?immutable=1`,
    constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
  )
}

/** The read-only command handle: the same legacy, test-path and migration refusals as a writable open. */
function commandReadOnlyDatabase(): Database {
  if (readOnlyHandle) return refuseOrReloadStaleSchema(readOnlyHandle, false)
  const legacyRefusal = legacyDatabaseRefusal()
  if (legacyRefusal) throw new Error(legacyRefusal)
  assertTestHubDatabasePathForTestProcess()
  if (!existsSync(DB_PATH)) throw new Error(missingHubDatabaseMessage())
  const access = hubStoreAccess(restrictedHubActor(), DB_PATH)
  const opened = openReadOnlyHubStore(access.openMode === 'read-only-immutable')
  opened.exec('PRAGMA busy_timeout = 15000; PRAGMA foreign_keys = ON;')
  const refused = migrationRefusal(opened)
  if (refused) {
    opened.close()
    throw new Error(refused)
  }
  readOnlyHandle = opened
  return opened
}

export function db(): Database {
  if (databaseAccess.active()) return commandReadOnlyDatabase()
  if (handle) return refuseOrReloadStaleSchema(handle, false)
  assertTestHubDatabasePathForTestProcess()
  requireDatabase()
  const access = hubStoreAccess(restrictedHubActor(), DB_PATH)
  const d =
    access.openMode === 'read-write'
      ? new Database(DB_PATH, { readwrite: true, create: false })
      : openReadOnlyHubStore(access.openMode === 'read-only-immutable')
  d.exec('PRAGMA busy_timeout = 15000; PRAGMA foreign_keys = ON;')
  const refused = migrationRefusal(d)
  if (refused) {
    d.close()
    throw new Error(refused)
  }
  if (access.openMode === 'read-write') {
    d.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA wal_autocheckpoint = 100;
      PRAGMA journal_size_limit = 1048576;
      PRAGMA query_only = ON;
    `)
  }
  handle = d
  openedUserVersion = readUserVersion(d)
  return d
}

/** Run one query command against a SQLite-enforced read-only process handle. */
export function withReadOnlyDatabaseAccess<T>(action: () => T): T {
  return databaseAccess.run(action)
}

/**
 * Name the process holding hub's WAL write lock, or the reason it cannot be named.
 * Sampling hub's own store path through the shared probe lets a refused write report the
 * writer that held the lock, and reports the same unavailable reasons the orchestrator does.
 */
export async function hubDatabaseLockHolder(
  inspect: (storePath: string) => Promise<WalWriteLockSampleResult> = sampleWalWriteLock,
  commandOf: (pid: number) => string | null = processCommandLine,
): Promise<DatabaseLockRefusalFacts['holder']> {
  try {
    const sampled = await inspect(DB_PATH)
    return databaseLockHolder({
      sampled,
      command:
        sampled.supported && sampled.holderPid !== null ? commandOf(sampled.holderPid) : null,
    })
  } catch (error) {
    return databaseLockHolder({ failed: error })
  }
}

/** Open the only sanctioned multi-statement write transaction. */
export function writeTransaction<T>(fn: (conn: Database) => T, database?: Database): T {
  if (databaseAccess.active())
    throw new Error(
      renderRefusal(
        refusal(
          'hub-db.read-only-write-refused',
          'refusing to open a write transaction from a read-only command',
          {
            kind: 'edit',
            text: 'run the command that performs the write, not a read-only one; a read-only command must not call writeTransaction',
          },
        ),
      ),
    )
  assertHubStoreWritable(database)
  const target = database ?? db()
  const conn = refuseOrReloadStaleSchema(target, true)
  const depth = writeDepth.get(conn) ?? 0
  if (depth === 0) conn.exec('PRAGMA query_only = OFF')
  writeDepth.set(conn, depth + 1)
  let beganMs: number | null = null
  try {
    return conn
      .transaction(() => {
        if (depth === 0) beganMs = performance.timeOrigin + performance.now()
        return fn(conn)
      })
      .immediate()
  } finally {
    if (depth === 0) {
      const endedMs = performance.timeOrigin + performance.now()
      if (beganMs !== null)
        measureFinishedWrite(conn, beganMs, endedMs, { excludedCallerFiles: [dbSourcePath] })
      writeDepth.delete(conn)
      conn.exec('PRAGMA query_only = ON')
    } else {
      writeDepth.set(conn, depth)
    }
  }
}

export const nowIso = () => new Date().toISOString()

export function unauthorizedHubMigrationMessage(path = DB_PATH): string {
  return (
    `refusing to migrate the default store: cannot establish an authorized ${PLATFORM_NAME} installation: ${path}\n` +
    'invariant: A default store is created or migrated only by a checkout or an installed distribution.\n' +
    `cleared by: run ${PLATFORM_SLUG} machine migrate from a checkout or reinstall ${PLATFORM_NAME}`
  )
}

export function formatMigrationRepairSummary(
  repairs: { reason: string; count: number }[],
): string | null {
  if (!repairs.length) return null
  return `task_identity_migration_repairs: ${repairs.map((repair) => `${repair.reason}=${repair.count}`).join(', ')}`
}

type MigrationResult = {
  path: string
  versions: string[]
  repairs: { reason: string; count: number }[]
}

export async function questionIdentitiesForMigrations(
  d: Database,
  readQuestionIdentities: (numbers: readonly number[]) => Promise<readonly QuestionIdentity[]>,
): Promise<readonly QuestionIdentity[]> {
  if (!pendingMigrationTags(d).includes('0036_question_uuid_key')) return []
  const hasQuestionTable = d
    .query<{ present: number }, []>(
      "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='question') present",
    )
    .get()?.present
  if (!hasQuestionTable) return []
  const numbers = d
    .query<{ number: number }, []>('SELECT DISTINCT question_id number FROM question')
    .all()
    .map(({ number }) => number)
    .sort((left, right) => left - right)
  if (!numbers.length) return []
  try {
    return await readQuestionIdentities(numbers)
  } catch (error) {
    throw new Error(
      renderRefusal(
        refusal(
          'migration.question-identity-map-unreadable',
          `refusing question UUID migration: could not obtain the orchestrator identity map\n${error instanceof Error ? error.message : String(error)}`,
          { kind: 'edit', text: `run \`${PLATFORM_SLUG} machine migrate\`` },
        ),
      ),
    )
  }
}

function openMigrationDatabase(): { database: Database; create: boolean } {
  if (hubStoreAccess(restrictedHubActor(), DB_PATH).migrationsRefused)
    throw new Error(restrictedActorWriteRefusal())
  const legacyRefusal = legacyDatabaseRefusal()
  if (legacyRefusal) throw new Error(legacyRefusal)
  const create = !existsSync(DB_PATH)
  const creationRefusal = create
    ? implicitHubDatabaseCreationRefusal(
        Boolean(process.env.BOTTEGA_HUB_DB),
        authorizedHubInstallation(),
      )
    : null
  if (creationRefusal) throw new Error(creationRefusal)
  const authorizationRefusal = !create
    ? existingDefaultStoreMigrationRefusal(
        Boolean(process.env.BOTTEGA_HUB_DB),
        authorizedHubInstallation(),
      )
    : null
  if (authorizationRefusal) throw new Error(authorizationRefusal)
  if (create) mkdirSync(dirname(DB_PATH), { recursive: true })
  const database = new Database(DB_PATH, { readwrite: true, create })
  database.exec('PRAGMA busy_timeout = 15000; PRAGMA foreign_keys = ON;')
  return { database, create }
}

function migrateOpenDatabase(
  d: Database,
  create: boolean,
  questionIdentities: readonly QuestionIdentity[],
  cursorIdentities: readonly WorkflowCursorIdentityRow[] = [],
): MigrationResult {
  const repairCounts = () => {
    const exists = d
      .query<{ count: number }, []>(
        "SELECT COUNT(*) count FROM sqlite_master WHERE type='table' AND name='task_identity_migration_repairs'",
      )
      .get()?.count
    return new Map(
      exists
        ? d
            .query<{ reason: string; count: number }, []>(
              `SELECT reason,COUNT(*) count FROM task_identity_migration_repairs
               GROUP BY reason ORDER BY reason`,
            )
            .all()
            .map((row) => [row.reason, row.count] as const)
        : [],
    )
  }
  const before = repairCounts()
  const identity = create ? machineId() : storedMachineId()
  if (!identity)
    throw new Error(
      renderRefusal(
        refusal(
          'migration.machine-identity-missing',
          'refusing to migrate hub before carrying over the machine identity',
          { kind: 'edit', text: `run \`${PLATFORM_SLUG} machine migrate\`` },
        ),
      ),
    )
  const versions = applyMigrations(
    d,
    undefined,
    { machine_id: identity },
    questionIdentities,
    cursorIdentities,
  )
  const repairs = [...repairCounts()]
    .map(([reason, count]) => ({ reason, count: count - (before.get(reason) ?? 0) }))
    .filter((row) => row.count > 0)
  return { path: DB_PATH, versions, repairs }
}

/** The only production path that creates or changes the hub schema. */
export function migrateDatabase(
  questionIdentities: readonly QuestionIdentity[] = [],
): MigrationResult {
  const { database, create } = openMigrationDatabase()
  try {
    return migrateOpenDatabase(database, create, questionIdentities)
  } finally {
    database.close()
  }
}

export async function migrateDatabaseWithQuestionIdentityMap(
  readQuestionIdentities: (numbers: readonly number[]) => Promise<readonly QuestionIdentity[]>,
  readCursorIdentities: () => Promise<readonly WorkflowCursorIdentityRow[]> = async () => [],
): Promise<MigrationResult> {
  const { database, create } = openMigrationDatabase()
  try {
    const questionIdentities = await questionIdentitiesForMigrations(
      database,
      readQuestionIdentities,
    )
    let cursorIdentities: readonly WorkflowCursorIdentityRow[] = []
    if (pendingMigrationTags(database).includes('0038_workflow_cursor_uuid_key')) {
      try {
        cursorIdentities = await readCursorIdentities()
      } catch (error) {
        throw new Error(
          renderRefusal(
            refusal(
              'migration.cursor-identity-map-unreadable',
              `refusing workflow cursor UUID migration: could not obtain the orchestrator identity map\n${error instanceof Error ? error.message : String(error)}`,
              { kind: 'edit', text: `run \`${PLATFORM_SLUG} machine migrate\`` },
            ),
          ),
        )
      }
    }
    return migrateOpenDatabase(database, create, questionIdentities, cursorIdentities)
  } finally {
    database.close()
  }
}
