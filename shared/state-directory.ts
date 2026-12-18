import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { FROZEN_STATE_NAMES, PLATFORM_SLUG } from './brand.ts'

export type StateEnvironment = Record<string, string | undefined>

/** Resolve aliases for a path that may not exist yet by resolving its nearest existing parent. */
export function realPathForPotentialPath(path: string): string {
  let existing = resolve(path)
  const missing: string[] = []
  while (!existsSync(existing)) {
    const parent = dirname(existing)
    if (parent === existing) break
    missing.unshift(basename(existing))
    existing = parent
  }
  return resolve(realpathSync(existing), ...missing)
}

/** Pure permission decision over paths whose filesystem aliases have already been resolved. */
export function temporaryStateStoreMigrationAllowed(
  resolvedStorePath: string,
  resolvedTemporaryDirectory: string,
): boolean {
  const child = relative(resolvedTemporaryDirectory, resolvedStorePath)
  return child !== '' && child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child)
}

/** The platform-specific override name is derived from the one canonical slug. */
export const STATE_HOME_ENV = `${PLATFORM_SLUG.toUpperCase()}_STATE_HOME`
export const ORCHESTRATOR_DATABASE_ENV = `${PLATFORM_SLUG.toUpperCase()}_ORCHESTRATOR_DB`
export const ORCHESTRATOR_DATABASE_WRITE_ENV = `${ORCHESTRATOR_DATABASE_ENV}_WRITE`
function discardStorePath(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'NUL' : '/dev/null'
}

export const DISCARD_STORE_PATH = discardStorePath(process.platform)
export const HUB_DATABASE_ENV = `${PLATFORM_SLUG.toUpperCase()}_HUB_DB`
const RECORD_SYNC_QUEUE_DIRECTORY = 'record-sync-queue'
export const RECORD_SYNC_PENDING_MARKER = 'pending'

export function isDiscardStorePath(path: string, platform = process.platform): boolean {
  const discard = discardStorePath(platform)
  return platform === 'win32' ? path.toUpperCase() === discard : path === discard
}

/** Resolve the per-user state root using only the supplied environment. */
export function resolveStateRoot(env: StateEnvironment): string {
  const override = env[STATE_HOME_ENV]
  if (override) {
    if (!isAbsolute(override)) {
      throw new Error(
        `${STATE_HOME_ENV} must be an absolute state root; set it to an absolute path`,
      )
    }
    return override
  }
  const xdg = env.XDG_STATE_HOME
  if (xdg && isAbsolute(xdg)) return join(xdg, PLATFORM_SLUG)
  const home = env.HOME
  if (!home) {
    throw new Error(
      `cannot resolve ${PLATFORM_SLUG} state directory: set HOME, or set ${STATE_HOME_ENV} to an absolute state root`,
    )
  }
  return join(home, '.local', 'state', PLATFORM_SLUG)
}

export type StatePaths = {
  root: string
  orchestratorDirectory: string
  orchestratorDatabase: string
  orchestratorRuns: string
  hubDirectory: string
  hubDatabase: string
  retrievalDirectory: string
  retrievalDatabase: string
}

/** Compose every frozen state path from the single resolved root. */
export function resolveStatePaths(env: StateEnvironment): StatePaths {
  const root = resolveStateRoot(env)
  const orchestratorDirectory = join(root, 'orchestrator')
  const hubDirectory = join(root, 'hub')
  const retrievalDirectory = join(root, 'retrieval')
  return {
    root,
    orchestratorDirectory,
    orchestratorDatabase: join(orchestratorDirectory, FROZEN_STATE_NAMES.orchestratorDatabase),
    orchestratorRuns: join(orchestratorDirectory, FROZEN_STATE_NAMES.runsDirectory),
    hubDirectory,
    hubDatabase: join(hubDirectory, FROZEN_STATE_NAMES.hubDatabase),
    retrievalDirectory,
    retrievalDatabase: join(retrievalDirectory, FROZEN_STATE_NAMES.retrievalDatabase),
  }
}

export function concernStateDirectory(
  concern: 'orchestrator' | 'hub',
  env: StateEnvironment,
): string {
  const paths = resolveStatePaths(env)
  return concern === 'orchestrator' ? paths.orchestratorDirectory : paths.hubDirectory
}

export function autonomyContextDirectory(env: StateEnvironment): string {
  return join(concernStateDirectory('orchestrator', env), 'autonomy-context')
}

/** Machine-local prepared dependencies, partitioned by project and content key. */
export function prepareCacheDirectory(
  env: StateEnvironment,
  project: string,
  key?: string,
): string {
  return join(resolveStateRoot(env), 'prepare', project, ...(key ? [key] : []))
}

/** Machine-local publications that associate harness processes with their current session. */
export function harnessSessionDirectory(env: StateEnvironment): string {
  return join(concernStateDirectory('orchestrator', env), 'harness-sessions')
}

/** Directory launchd watches for pending hosted-record evidence. */
export function recordSyncQueueDirectory(env: StateEnvironment): string {
  return join(resolveStatePaths(env).orchestratorDirectory, RECORD_SYNC_QUEUE_DIRECTORY)
}

/** Pending local-dashboard login tokens, denied to sandboxed workers. */
export function hubLoginTokenDirectory(env: StateEnvironment): string {
  return join(concernStateDirectory('hub', env), 'login-tokens')
}

/** The directory holding the record session and its write staging; denied whole to sandboxes. */
export function recordSessionDirectory(env: StateEnvironment): string {
  return join(resolveStateRoot(env), 'record')
}

/** The owner-only file holding the record session when file storage is selected. */
export function recordSessionPath(env: StateEnvironment): string {
  return join(recordSessionDirectory(env), 'session')
}

/** Shared change stamp for both keychain-backed and file-backed record sessions. */
export function recordSessionStampPath(env: StateEnvironment): string {
  return join(recordSessionDirectory(env), 'session.stamp')
}

/** Disposable file used to prove the file-backed record-session store is writable. */
export function recordSessionProbePath(env: StateEnvironment): string {
  return join(recordSessionDirectory(env), '.session-probe')
}

/** Machine-only record of the Claude MCP placement last applied by settings reconciliation. */
export function claudeMcpPlacementPath(env: StateEnvironment): string {
  return join(resolveStatePaths(env).orchestratorDirectory, 'claude-mcp-placement.json')
}

/** Create a 0700 directory, refusing a symlink, a non-directory or one this user does not own. */
function ensureOwnedPrivateDirectory(directory: string, noun: string): string {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const pathStat = lstatSync(directory)
  if (pathStat.isSymbolicLink() || !pathStat.isDirectory()) {
    throw new Error(`${noun} path is not a directory: ${directory}`)
  }
  const descriptor = openSync(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  )
  try {
    const descriptorStat = fstatSync(descriptor)
    const getuid = process.getuid
    if (!getuid) throw new Error(`${noun} directory ownership is unavailable`)
    const uid = getuid()
    if (!descriptorStat.isDirectory() || descriptorStat.uid !== uid) {
      throw new Error(`${noun} directory is not owned by the current user: ${directory}`)
    }
    fchmodSync(descriptor, 0o700)
  } finally {
    closeSync(descriptor)
  }
  return directory
}

/** Ensure the file-backed record-session directory exists and belongs to this user. */
export function ensureRecordSessionDirectory(env: StateEnvironment): string {
  return ensureOwnedPrivateDirectory(recordSessionDirectory(env), 'record session')
}

/** Ensure the sandbox-denied login-token directory exists with private permissions. */
export function ensureHubLoginTokenDirectory(env: StateEnvironment): string {
  return ensureOwnedPrivateDirectory(hubLoginTokenDirectory(env), 'hub login-token')
}

/** Ensure the harness-session publication directory exists and belongs to this user. */
export function ensureHarnessSessionDirectory(env: StateEnvironment): string {
  return ensureOwnedPrivateDirectory(harnessSessionDirectory(env), 'harness session')
}

export function resolveOrchestratorDatabase(env: StateEnvironment): string {
  const override = env[ORCHESTRATOR_DATABASE_ENV]
  return override ? resolve(override) : resolveStatePaths(env).orchestratorDatabase
}

/** The retired default filename, retained only for the one-way setup migration and refusal. */
export const LEGACY_ORCHESTRATOR_DATABASE = ['orch', 'db'].join('.')

export function resolveRunsDirectory(env: StateEnvironment): string {
  if (env.BOTTEGA_RUNS) return resolve(env.BOTTEGA_RUNS)
  const databaseOverride = env[ORCHESTRATOR_DATABASE_ENV]
  if (databaseOverride)
    return join(dirname(resolve(databaseOverride)), FROZEN_STATE_NAMES.runsDirectory)
  return resolveStatePaths(env).orchestratorRuns
}

export function resolveHubDatabase(env: StateEnvironment): string {
  const override = env[HUB_DATABASE_ENV]
  return override ? resolve(override) : resolveStatePaths(env).hubDatabase
}

export function resolveRetrievalDatabase(env: StateEnvironment): string {
  return resolveStatePaths(env).retrievalDatabase
}

export type LegacyStoreMove = {
  legacyStore: string
  destinationStore: string
  legacyRuns?: string
  destinationRuns?: string
}

export type LegacyStoreFacts = {
  store: boolean
  wal: boolean
  shm: boolean
  journal: boolean
  runs?: boolean
  destinationStore: boolean
}

/** Pure refusal decision shared by both stores; callers supply filesystem facts. */
export function legacyStoreRefusal(
  facts: LegacyStoreFacts,
  move: LegacyStoreMove,
  remedy = 'check any existing destination before moving, then move the existing state before retrying (sidecars and runs when present)',
): string | null {
  const paths: [string, string][] = []
  if (facts.store) paths.push([move.legacyStore, move.destinationStore])
  if (facts.wal) paths.push([`${move.legacyStore}-wal`, `${move.destinationStore}-wal`])
  if (facts.shm) paths.push([`${move.legacyStore}-shm`, `${move.destinationStore}-shm`])
  if (facts.journal) {
    paths.push([`${move.legacyStore}-journal`, `${move.destinationStore}-journal`])
  }
  if (facts.runs && move.legacyRuns && move.destinationRuns) {
    paths.push([move.legacyRuns, move.destinationRuns])
  }
  if (paths.length === 0) return null
  return (
    `refusing to open state while legacy state exists${facts.destinationStore ? ' and the destination store already exists' : ''}\n` +
    `${remedy}:\n` +
    paths.map(([source, destination]) => `  ${source} -> ${destination}`).join('\n')
  )
}

if (import.meta.main) {
  const concern = process.argv[2]
  const kind = process.argv[3]
  const env = process.env as StateEnvironment
  if (concern === 'environment' && kind === undefined) console.log(STATE_HOME_ENV)
  else if (concern === 'root' && kind === undefined) console.log(resolveStateRoot(env))
  else if (concern === 'orchestrator' && kind === 'database') {
    console.log(resolveOrchestratorDatabase(env))
  } else if (concern === 'orchestrator' && kind === 'runs') {
    console.log(resolveRunsDirectory(env))
  } else if (concern === 'orchestrator' && kind === 'record-sync-queue') {
    console.log(recordSyncQueueDirectory(env))
  } else if (concern === 'orchestrator' && kind === 'record-sync-marker') {
    console.log(RECORD_SYNC_PENDING_MARKER)
  } else if (concern === 'hub' && kind === 'database') {
    console.log(resolveHubDatabase(env))
  } else {
    throw new Error(
      'working form: bun shared/state-directory.ts environment | root | orchestrator <database|runs|record-sync-queue|record-sync-marker> | hub database',
    )
  }
}
