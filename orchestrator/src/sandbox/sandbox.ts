// concern: readonly sandbox policy and its sandbox-runtime adapter; must not know run control, worktrees, or CLI grammar.

import {
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import type { SandboxRuntimeConfig as LibrarySandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime'
import { PLATFORM_SLUG, WORKER_MCP_SERVER_NAME } from '../../../shared/brand.ts'
import type { ConfigEnvironment } from '../../../shared/config-directory.ts'
import { fileBackedSecretPaths } from '../../../shared/file-backed-secret-paths.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { bottegaEntryArgv } from '../../../shared/self-spawn.ts'
import { ensureHubLoginTokenDirectory } from '../../../shared/state-directory.ts'
import { disabledProjectMcpServers } from '../mcp/mcp-probe.ts'
import { createNoFollowFile } from '../no-follow-file.ts'
import { type Project, projectAt, projectsIncludingRetired } from '../project/projects.ts'
import { mainStackGateAddresses } from '../resources/main-stack-network.ts'
import { runHarnessStateDir, runWorkerHomeDir } from '../run-owned-paths.ts'
import { areaReadPolicy, isAtOrBelow } from './area-read-policy.ts'
import {
  type RunningInstallLayout,
  resolveRunningInstallLayout,
  runningInstallReadCarveouts,
} from './install-read-policy.ts'
import { linkedNodeModules, permittedNodeModuleCarvebacks } from './node-module-read-carvebacks.ts'
import { assembleAreaReadProfile } from './sandbox-area-read-profile.ts'
import { launchWithSandboxRuntime, resetSandboxRuntime } from './sandbox-runtime.ts'
import { sandboxDeveloperDirectory, sandboxToolchainPrefix } from './sandbox-toolchain-path.ts'
import { missingWritableRoots, WritableRootRefusalError } from './sandbox-writable-roots.ts'
import { decideWeakerNetworkIsolation, endpointHost } from './weaker-network-isolation.ts'
import { workerRuntimeReadCarvebacks } from './worker-runtime-read-carvebacks.ts'
import { ownWorktreeRootEntries } from './worktree-root-entries.ts'

export type SandboxRuntimeConfig = {
  network: {
    allowedDomains: string[]
    deniedDomains: string[]
    allowUnixSockets: string[]
    allowLocalBinding: boolean
  }
  filesystem: {
    denyRead: string[]
    /** Paths allowed back inside denyRead entries; reads are otherwise allow-by-default. */
    allowWithinDeny: string[]
    allowWrite: string[]
    denyWrite: string[]
  }
  /** SRT option that lets macOS trustd verify public TLS certificates. Default off. */
  enableWeakerNetworkIsolation?: boolean
}

/** Pin operator state before a worker's isolated HOME changes implicit resolution. */
export type RunSandbox = 'host' | 'srt'

function emptyProjectRegisterRefusal(): string {
  return renderRefusal(
    refusal(
      'sandbox.project-register-empty',
      `${PLATFORM_SLUG} sandbox refusal: the project register is empty`,
      {
        kind: 'command',
        argv: [PLATFORM_SLUG, 'project', 'add', '<path>'],
      },
    ),
  )
}

/** Operator env file denied by every readonly-lens profile. */
const READONLY_LENS_OPERATOR_ENV_FILE = '~/.claude/.env'

/** Login keychain paths denied by every readonly-lens profile. */
const READONLY_LENS_LOGIN_KEYCHAIN_PATHS = [
  '~/Library/Keychains/login.keychain',
  '~/Library/Keychains/login.keychain-db',
] as const

/** Sensitive operator paths denied by every readonly-lens profile. */
export const READONLY_LENS_DENY_PATHS = [
  '~/.ssh', // private SSH keys and host credentials
  '~/.aws', // AWS access keys and session credentials
  READONLY_LENS_OPERATOR_ENV_FILE, // MCP and service tokens
  '~/.config/gcloud', // Google Cloud application credentials
  ...READONLY_LENS_LOGIN_KEYCHAIN_PATHS,
  '~/.local/share/keyrings', // Linux Secret Service keyrings
  '~/.local/share/kwalletd', // KDE Wallet stores
] as const

/**
 * Host-control sockets are denied for every read-only worker.
 */
const READONLY_LENS_DENY_SOCKETS = ['/var/run/docker.sock', '/run/docker.sock'] as const

/** Shared SRT temp defaults denied to read-only workers. */
export const READONLY_LENS_DENY_WRITE_PATHS = ['/tmp/claude', '/private/tmp/claude'] as const

/** Loopback TCP is allowed on every readonly-lens SRT profile. */
export const READONLY_LENS_ALLOW_LOCAL_BINDING = true

/** Reads denied by every SRT profile, including profiles outside normal runs. */
function mandatorySrtDenyRead(environment: ConfigEnvironment = process.env): string[] {
  return [
    ...READONLY_LENS_DENY_PATHS.map(expandHome).map((path) => resolve(path)),
    ...fileBackedSecretPaths(environment),
  ]
}

/** Construct an SRT profile while preserving the mandatory read denials. */
export function createSandboxRuntimeConfig(
  profile: SandboxRuntimeConfig,
  environment: ConfigEnvironment = process.env,
): SandboxRuntimeConfig {
  return {
    ...profile,
    enableWeakerNetworkIsolation: profile.enableWeakerNetworkIsolation === true,
    filesystem: {
      ...profile.filesystem,
      denyRead: [
        ...new Set([...mandatorySrtDenyRead(environment), ...profile.filesystem.denyRead]),
      ],
    },
  }
}

export function expandHome(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/')) return join(homedir(), path.slice(2))
  return path
}

export function resolveSecretPaths(project: Project | null): string[] {
  if (!project) return []
  return (project.settings.secretPaths ?? []).map((entry) => {
    const expanded = expandHome(entry)
    return isAbsolute(expanded) ? resolve(expanded) : resolve(project.path, expanded)
  })
}

function denyReadCovers(denyRead: readonly string[], path: string): boolean {
  return denyRead.some((denied) => isAtOrBelow(path, denied))
}

function readonlyLensOperatorEnvFileDenyPaths(envFilePaths: readonly string[]): string[] {
  return [...new Set(envFilePaths.map((path) => resolve(path)))]
}

function readonlyLensLoginKeychainDenyPaths(keychainPaths: readonly string[]): string[] {
  return [...new Set(keychainPaths.map((path) => resolve(path)))]
}

/** Whether a readonly-lens denyRead list denies the operator env file. */
export function readonlyLensDeniesOperatorEnvFile(
  denyRead: readonly string[],
  envFilePaths: readonly string[],
): boolean {
  return readonlyLensOperatorEnvFileDenyPaths(envFilePaths).some((path) =>
    denyReadCovers(denyRead, path),
  )
}

/** Whether a readonly-lens denyRead list denies the login keychain. */
export function readonlyLensDeniesLoginKeychain(
  denyRead: readonly string[],
  keychainPaths: readonly string[],
): boolean {
  return readonlyLensLoginKeychainDenyPaths(keychainPaths).some((path) =>
    denyReadCovers(denyRead, path),
  )
}

function protectedDenyPaths(project: Project | null, environment: ConfigEnvironment): string[] {
  return [
    ...new Set([
      ...mandatorySrtDenyRead(environment),
      ...readonlyLensLoginKeychainDenyPaths(READONLY_LENS_LOGIN_KEYCHAIN_PATHS.map(expandHome)),
      ...resolveSecretPaths(project),
    ]),
  ]
}

/** Resolved deny lists a confinement report needs; the report itself reads no home. */
export function readonlyLensReportInputs(
  environment: ConfigEnvironment,
  project: Project | null = null,
  socketDenyPaths: readonly string[] = readonlyLensSocketDenyPaths(),
): {
  denyRead: readonly string[]
  envFilePaths: string[]
  keychainPaths: string[]
} {
  return {
    denyRead: [...protectedDenyPaths(project, environment), ...socketDenyPaths],
    envFilePaths: readonlyLensOperatorEnvFileDenyPaths([
      expandHome(READONLY_LENS_OPERATOR_ENV_FILE),
    ]),
    keychainPaths: readonlyLensLoginKeychainDenyPaths(
      READONLY_LENS_LOGIN_KEYCHAIN_PATHS.map(expandHome),
    ),
  }
}

function refuseProtectedOverlap(
  label: string,
  protectedDenies: readonly string[],
  worktree: string,
  runtimeDir: string,
): void {
  for (const denied of protectedDenies) {
    if (isAtOrBelow(denied, worktree) || isAtOrBelow(worktree, denied)) {
      throw new Error(
        `${label} sandbox refusal: a registered secret path cannot be inside the worktree (${denied})`,
      )
    }
    if (isAtOrBelow(denied, runtimeDir)) {
      throw new Error(
        `${label} sandbox refusal: a registered secret path cannot be inside the run directory (${denied})`,
      )
    }
    if (isAtOrBelow(runtimeDir, denied)) {
      throw new Error(
        `${label} sandbox refusal: a registered secret path cannot contain the run directory (${denied})`,
      )
    }
  }
}

export function readonlyLensProfile(input: {
  worktree: string
  runtimeDir: string
  scratchDir?: string
  allowWrite?: string[]
  project: Project | null
  registeredProjects: readonly Project[]
  agent: string
  path?: string
  baseUrl?: string | null
  nodeModuleLinks?: string[]
  mcpAllowlist?: string[]
  environment?: ConfigEnvironment
  denySharedTemp?: boolean
  socketDenyPaths?: readonly string[]
  installLayout?: RunningInstallLayout
  onWarning?: (message: string) => void
  platform?: 'darwin' | 'linux'
  ownWorktreeRootEntries?: readonly string[]
}): SandboxRuntimeConfig {
  if (input.registeredProjects.length === 0) throw new Error(emptyProjectRegisterRefusal())
  const environment = input.environment ?? process.env
  const toolchain = (input.path ?? process.env.PATH ?? '')
    .split(delimiter)
    .filter(Boolean)
    .map((path) => resolve(path))
  const vendorDomains =
    input.agent === 'grok' ? ['cli-chat-proxy.grok.com', 'auth.x.ai', 'api.x.ai'] : []
  const worktree = resolve(input.worktree)
  const runtimeDir = resolve(input.runtimeDir)
  const scratchDir = input.scratchDir ? resolve(input.scratchDir) : null
  const allowWrite = [
    ...new Set(
      (input.allowWrite ?? [worktree, runtimeDir, ...(scratchDir ? [scratchDir] : [])]).map(
        (path) => resolve(path),
      ),
    ),
  ]
  const protectedDenies = protectedDenyPaths(input.project, environment)
  const installLayout = input.installLayout ?? resolveRunningInstallLayout(environment)
  const runningInstallRoot = resolveRunningInstallLayout(environment).root
  refuseProtectedOverlap('readonly-lens', protectedDenies, worktree, runtimeDir)
  const areas = areaReadPolicy({
    worktree,
    runtimeDir,
    scratchDir: scratchDir ?? undefined,
    project: input.project,
    registeredProjects: input.registeredProjects,
    environment,
    platform: input.platform ?? (process.platform === 'linux' ? 'linux' : 'darwin'),
    ownWorktreeRootEntries: input.ownWorktreeRootEntries ?? ownWorktreeRootEntries(input.project),
  })
  const nodeModuleLinks = permittedNodeModuleCarvebacks({
    links: input.nodeModuleLinks ?? linkedNodeModules(input.worktree),
    areaDenies: areas.deny,
    projectRoot: input.project?.path,
    runningInstallRoot,
    onWarning: input.onWarning ?? console.warn,
  })
  const candidateAllows = [
    ...new Set([
      ...areas.allow,
      worktree,
      runtimeDir,
      ...toolchain,
      ...nodeModuleLinks,
      join(homedir(), '.claude.json'),
      process.execPath,
      ...runningInstallReadCarveouts(installLayout),
      ...workerRuntimeReadCarvebacks(environment),
    ]),
  ]
  // SRT reads are allow-by-default. This list only carves paths back out of
  // denyRead; it is not, and must not be read as, a read confinement boundary.
  const readProfile = assembleAreaReadProfile({
    areaDeny: areas.deny,
    candidateAllows,
    protectedDenies,
    socketDenyPaths: input.socketDenyPaths ?? readonlyLensSocketDenyPaths(),
  })
  const isolation = decideWeakerNetworkIsolation({ base_url: input.baseUrl })
  return createSandboxRuntimeConfig(
    {
      enableWeakerNetworkIsolation: isolation.enabled,
      network: {
        allowedDomains: [
          ...new Set([
            ...vendorDomains,
            ...endpointHost(input.baseUrl),
            ...LOOPBACK_DOMAINS,
            ...(input.mcpAllowlist ?? []),
          ]),
        ],
        deniedDomains: [],
        allowUnixSockets: [],
        // On macOS srt's one switch covers both binding and outbound loopback.
        // The per-run bottega-ask listener uses an OS-assigned loopback port, so it
        // cannot be named in the static domain list before srt starts.
        allowLocalBinding: READONLY_LENS_ALLOW_LOCAL_BINDING,
      },
      filesystem: {
        ...readProfile,
        allowWrite,
        denyWrite: input.denySharedTemp === false ? [] : [...READONLY_LENS_DENY_WRITE_PATHS],
      },
    },
    environment,
  )
}

type SocketPathResolver = (path: string) => string | null

/** Canonicalize socket deny parents while preserving unresolved paths to fail closed. */
export function canonicalSocketDenyPaths(
  paths: readonly string[],
  resolver: SocketPathResolver,
): string[] {
  const resolved: string[] = []
  const seen = new Set<string>()
  for (const path of paths) {
    const parent = resolver(dirname(path))
    const canonical = parent === null ? path : join(parent, basename(path))
    if (seen.has(canonical)) continue
    seen.add(canonical)
    resolved.push(canonical)
  }
  return resolved
}

const realSocketParentPath: SocketPathResolver = (path) => {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

/** Host-control sockets with canonical parents in the form SRT can mask safely. */
export function readonlyLensSocketDenyPaths(): string[] {
  return canonicalSocketDenyPaths(READONLY_LENS_DENY_SOCKETS, realSocketParentPath)
}

const LOOPBACK_DOMAINS = ['localhost', '127.0.0.1', '[::1]'] as const

export function isWritingAcpRun(transport: 'cli' | 'acp', writesRepo: boolean): boolean {
  return transport === 'acp' && writesRepo
}

/** The complete filesystem write grant for one untrusted ACP writer. */
export function writingAcpWritableRoots(
  worktree: string,
  scratchDir: string,
  runtimeDir: string,
): string[] {
  return [resolve(worktree), resolve(scratchDir), resolve(runHarnessStateDir(runtimeDir))]
}

/**
 * Paths a writing ACP run's sandbox profile denies writes to, on top of whatever
 * the readonly-lens base denies. The linked-worktree git pointer lives here: a
 * write to it would let the worker choose which repository the orchestrator's
 * git operations resolve, so it is carved out of the writer's writable worktree.
 * The SRT profile and the orchestrator-served ACP file write read this one source.
 */
export function writingAcpDenyWrite(worktree: string): string[] {
  return [join(resolve(worktree), '.git')]
}

/** Read-only visibility with writes limited to one writing run's owned paths. */
export function writerProfile(input: {
  worktree: string
  runtimeDir: string
  scratchDir: string
  askAddress?: string
  relayAddress?: string
  project: Project
  registeredProjects: readonly Project[]
  agent: string
  path?: string
  baseUrl?: string | null
  nodeModuleLinks?: string[]
  environment?: ConfigEnvironment
  socketDenyPaths?: readonly string[]
  installLayout?: RunningInstallLayout
  serviceAddresses?: readonly string[]
}): SandboxRuntimeConfig {
  const worktree = resolve(input.worktree)
  const scratchDir = resolve(input.scratchDir)
  const allowWrite = writingAcpWritableRoots(worktree, scratchDir, input.runtimeDir)
  const gateAddresses = mainStackGateAddresses(input.project)
  const profile = readonlyLensProfile({
    ...input,
    worktree,
    scratchDir,
    allowWrite,
    denySharedTemp: false,
  })
  const broadLoopback = new Set<string>(LOOPBACK_DOMAINS)
  return {
    ...profile,
    network: {
      ...profile.network,
      allowedDomains: [
        ...profile.network.allowedDomains.filter((entry) => !broadLoopback.has(entry)),
        ...(input.askAddress ? [input.askAddress] : []),
        ...(input.relayAddress ? [input.relayAddress] : []),
        ...gateAddresses,
        ...(input.serviceAddresses ?? []),
      ],
      allowLocalBinding: false,
    },
    filesystem: {
      ...profile.filesystem,
      allowWrite,
      denyWrite: [...profile.filesystem.denyWrite, ...writingAcpDenyWrite(worktree)],
    },
  }
}

/** Writer-style confinement for a service launched on behalf of one tree. */
export function treeServiceProfile(
  input: Omit<Parameters<typeof writerProfile>[0], 'askAddress'> & { logDirectory: string },
): SandboxRuntimeConfig {
  const profile = writerProfile(input)
  return {
    ...profile,
    network: {
      ...profile.network,
      // SRT has no per-port bind policy. The architect ruled that this service-only
      // profile may bind loopback-wide; the worker's own writer profile stays false.
      allowLocalBinding: true,
    },
    filesystem: {
      ...profile.filesystem,
      allowWrite: [...profile.filesystem.allowWrite, resolve(input.logDirectory)],
    },
  }
}

/** Write-deny everywhere except a throwaway directory; loopback only; protected secrets denied. */
export function probeSandboxProfile(input: {
  allowWriteDir: string
  cwd: string
  project: Project
  registeredProjects: readonly Project[]
  environment?: ConfigEnvironment
  socketDenyPaths?: readonly string[]
  installLayout?: RunningInstallLayout
  platform?: 'darwin' | 'linux'
  ownWorktreeRootEntries?: readonly string[]
}): SandboxRuntimeConfig {
  if (input.registeredProjects.length === 0) throw new Error(emptyProjectRegisterRefusal())
  const allowWrite = resolve(input.allowWriteDir)
  const cwd = resolve(input.cwd)
  const environment = input.environment ?? process.env
  const protectedDenies = protectedDenyPaths(input.project, environment)
  refuseProtectedOverlap('probe', protectedDenies, cwd, allowWrite)
  const areas = areaReadPolicy({
    worktree: cwd,
    runtimeDir: allowWrite,
    scratchDir: allowWrite,
    project: input.project,
    registeredProjects: input.registeredProjects,
    environment,
    platform: input.platform ?? (process.platform === 'linux' ? 'linux' : 'darwin'),
    ownWorktreeRootEntries: input.ownWorktreeRootEntries ?? ownWorktreeRootEntries(input.project),
  })
  const readProfile = assembleAreaReadProfile({
    areaDeny: areas.deny,
    candidateAllows: [
      ...areas.allow,
      cwd,
      allowWrite,
      ...runningInstallReadCarveouts(
        input.installLayout ?? resolveRunningInstallLayout(environment),
      ),
      ...workerRuntimeReadCarvebacks(environment),
    ],
    protectedDenies,
    socketDenyPaths: input.socketDenyPaths ?? readonlyLensSocketDenyPaths(),
  })
  return {
    network: {
      allowedDomains: [...LOOPBACK_DOMAINS],
      deniedDomains: [],
      allowUnixSockets: [],
      allowLocalBinding: READONLY_LENS_ALLOW_LOCAL_BINDING,
    },
    filesystem: {
      ...readProfile,
      allowWrite: [allowWrite],
      denyWrite: [],
    },
  }
}

export function probeSandboxProfileForCwd(input: {
  allowWriteDir: string
  cwd: string
  database: Parameters<typeof projectAt>[1]
}): SandboxRuntimeConfig {
  const project = projectAt(input.cwd, input.database)
  if (!project)
    throw new Error(`${PLATFORM_SLUG} workflow probe: no registered project contains ${input.cwd}`)
  return probeSandboxProfile({
    allowWriteDir: input.allowWriteDir,
    cwd: input.cwd,
    project,
    registeredProjects: projectsIncludingRetired(input.database),
  })
}

export type SandboxSelection = {
  sandbox: RunSandbox
  profile: SandboxRuntimeConfig | null
  reason: string | null
}

/** Host-run reasons stay labeled as host; SRT profile notes use sandbox. */
export function sandboxReasonPrefix(sandbox: RunSandbox): 'sandbox host' | 'sandbox' {
  return sandbox === 'host' ? 'sandbox host' : 'sandbox'
}

export function isReadonlySandboxCandidate(input: {
  agent: string
  readsRepo: boolean
  writesRepo: boolean
}): boolean {
  return input.agent !== 'codex' && !input.writesRepo
}

function isSandboxCandidate(input: {
  agent: string
  readsRepo: boolean
  writesRepo: boolean
  writingAcp?: boolean
}): boolean {
  return isReadonlySandboxCandidate(input) || (input.writesRepo && input.writingAcp === true)
}

export type ReadonlySandboxKind = {
  sandbox: RunSandbox
  reason: string | null
  missingRoot: boolean
}

function readonlySandboxWriteRoots(input: {
  sharedReader?: boolean
  runtimeDir: string
  scratchDir?: string
}): string[] | undefined {
  if (!input.sharedReader) return undefined
  return [input.runtimeDir, ...(input.scratchDir ? [input.scratchDir] : [])]
}

/** Host-versus-srt decision dispatch uses before it builds an SRT profile. */
export function selectReadonlySandboxKind(input: {
  agent: string
  readsRepo: boolean
  writesRepo: boolean
  worktreePresent: boolean
  projectPresent: boolean
  override?: string
  writingAcp?: boolean
}): ReadonlySandboxKind {
  if (!isSandboxCandidate(input)) {
    return { sandbox: 'host', reason: null, missingRoot: false }
  }
  if (input.writingAcp) {
    if (!input.worktreePresent || !input.projectPresent) {
      return { sandbox: 'srt', reason: null, missingRoot: true }
    }
    if (input.override === 'host') {
      throw new Error('writing ACP sandbox refusal: BOTTEGA_SANDBOX=host cannot bypass srt')
    }
    return { sandbox: 'srt', reason: null, missingRoot: false }
  }
  // Preserve the repository seam exactly: an unregistered or not-yet-cut
  // readonly checkout was already a host run. No-repo jobs have no such
  // fallback because their isolate is the boundary this selector must build.
  if (input.readsRepo && (!input.worktreePresent || !input.projectPresent)) {
    return { sandbox: 'host', reason: null, missingRoot: false }
  }
  if (input.override === 'host') {
    return {
      sandbox: 'host',
      reason: input.readsRepo
        ? 'BOTTEGA_SANDBOX=host'
        : 'BOTTEGA_SANDBOX=host skipped the no-repo isolate sandbox; run is unconfined',
      missingRoot: false,
    }
  }
  if (!input.worktreePresent) {
    return { sandbox: 'srt', reason: null, missingRoot: true }
  }
  return { sandbox: 'srt', reason: null, missingRoot: false }
}

export function selectReadonlySandbox(input: {
  agent: string
  readsRepo: boolean
  writesRepo: boolean
  worktree: string | null
  runtimeDir: string
  scratchDir?: string
  project: Project | null
  registeredProjects: readonly Project[]
  override?: string
  path?: string
  baseUrl?: string | null
  mcpAllowlist?: string[]
  environment?: ConfigEnvironment
  writingAcp?: boolean
  askAddress?: string
  relayAddress?: string
  sharedReader?: boolean
  socketDenyPaths?: readonly string[]
  serviceAddresses?: readonly string[]
  kind?: ReadonlySandboxKind
}): SandboxSelection {
  const kind =
    input.kind ??
    selectReadonlySandboxKind({
      agent: input.agent,
      readsRepo: input.readsRepo,
      writesRepo: input.writesRepo,
      worktreePresent: Boolean(input.worktree),
      projectPresent: Boolean(input.project),
      override: input.override,
      writingAcp: input.writingAcp,
    })
  if (kind.missingRoot) {
    throw new Error(
      `${input.writesRepo ? 'writing ACP' : input.readsRepo ? 'readonly repository' : 'no-repo'} sandbox refusal: ` +
        'the sandbox root is missing',
    )
  }
  if (kind.sandbox !== 'srt') {
    return { sandbox: kind.sandbox, profile: null, reason: kind.reason }
  }
  const isolation = decideWeakerNetworkIsolation({ base_url: input.baseUrl })
  if (input.writingAcp) {
    if (!input.scratchDir || !input.project || !input.askAddress) {
      throw new Error(
        'writing ACP sandbox refusal: worktree, scratch, project, and ask endpoint are required',
      )
    }
    return {
      sandbox: 'srt',
      reason: isolation.enabled ? isolation.reason : kind.reason,
      profile: writerProfile({
        worktree: input.worktree!,
        runtimeDir: input.runtimeDir,
        scratchDir: input.scratchDir,
        askAddress: input.askAddress,
        relayAddress: input.relayAddress,
        project: input.project,
        registeredProjects: input.registeredProjects,
        agent: input.agent,
        path: input.path,
        baseUrl: input.baseUrl,
        environment: input.environment,
        socketDenyPaths: input.socketDenyPaths,
        serviceAddresses: input.serviceAddresses,
      }),
    }
  }
  return {
    sandbox: 'srt',
    reason: isolation.enabled ? isolation.reason : kind.reason,
    profile: readonlyLensProfile({
      worktree: input.worktree!,
      runtimeDir: input.runtimeDir,
      scratchDir: input.scratchDir,
      project: input.project,
      registeredProjects: input.registeredProjects,
      agent: input.agent,
      path: input.path,
      baseUrl: input.baseUrl,
      mcpAllowlist: input.mcpAllowlist,
      environment: input.environment,
      socketDenyPaths: input.socketDenyPaths,
      allowWrite: readonlySandboxWriteRoots(input),
    }),
  }
}

/** Translate orchestrator's policy vocabulary to the maintained runtime's configuration. */
export function sandboxRuntimeConfig(profile: SandboxRuntimeConfig): LibrarySandboxRuntimeConfig {
  const { allowWithinDeny, ...filesystem } = profile.filesystem
  return {
    ...profile,
    enableWeakerNetworkIsolation: profile.enableWeakerNetworkIsolation === true,
    filesystem: {
      denyRead: filesystem.denyRead,
      allowRead: allowWithinDeny,
      allowWrite: filesystem.allowWrite,
      denyWrite: filesystem.denyWrite,
    },
  }
}

/** Quote argv into the command input that sandbox-runtime wraps behind an argv shell launch; mirrors the runtime's unexported utils/shell-quote so the srt CLI and this adapter re-parse identically. */
function shellCommand(argv: string[]): string {
  return argv
    .map((arg) => {
      if (arg === '') return "''"
      if (/^[A-Za-z0-9_./:@+,-][A-Za-z0-9_./:=@+,-]*$/.test(arg)) return arg
      return `'${arg.replaceAll("'", `'"'"'`)}'`
    })
    .join(' ')
}

/** Initialize the run-scoped manager and return an argv-safe sandbox launch. */
export async function sandboxLaunchArgv(
  profile: SandboxRuntimeConfig,
  bin: string,
  argv: string[],
  temporaryDirectory: string,
  environment: ConfigEnvironment = process.env,
  launch: typeof launchWithSandboxRuntime = launchWithSandboxRuntime,
): Promise<string[]> {
  const missingRoots = missingWritableRoots(profile.filesystem.allowWrite, existsSync)
  if (missingRoots.length > 0) {
    throw new WritableRootRefusalError(
      `${PLATFORM_SLUG} sandbox refusal: granted writable roots do not exist: ${missingRoots.join(', ')}. ` +
        'The launch path that grants each root must create it before sandboxLaunchArgv, as prepareWritingAcpRunDirectories does for the writer harness root.',
    )
  }
  ensureHubLoginTokenDirectory(environment)
  const config = sandboxRuntimeConfig(profile)
  const command = `${sandboxToolchainPrefix(process.platform, sandboxDeveloperDirectory())}${shellCommand([bin, ...argv])}`
  return launch(config, command, temporaryDirectory, environment)
}

/** Bind one run's temp directory into repeated SRT launches. */
export function srtLauncher(profile: SandboxRuntimeConfig, temporaryDirectory: string) {
  return (bin: string, argv: string[]) => sandboxLaunchArgv(profile, bin, argv, temporaryDirectory)
}

/** Release the process-scoped runtime resources provisioned for this run. */
export async function resetSandbox(): Promise<void> {
  await resetSandboxRuntime()
}

const WORKER_MCP_TOML_TABLE = `mcp_servers.${WORKER_MCP_SERVER_NAME}`

function tomlTableName(line: string): string | null {
  return /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*$/.exec(line)?.[1] ?? null
}

function isOrchAskTable(name: string): boolean {
  return name === WORKER_MCP_TOML_TABLE || name.startsWith(`${WORKER_MCP_TOML_TABLE}.`)
}

/** Remove any user-registered bottega-ask table and its subtables. */
export function withoutRegisteredOrchAskServer(config: string): string {
  const kept: string[] = []
  let inAskTable = false
  for (const line of config.match(/[^\r\n]*(?:\r\n|\n|\r|$)/g) ?? []) {
    const table = tomlTableName(line)
    if (table) inAskTable = isOrchAskTable(table)
    if (!inAskTable) kept.push(line)
  }
  return kept.join('')
}

/** Read the argv from the same Grok table that the run-home writer owns. */
export function grokAskCommandFromConfig(config: string): string[] {
  const lines = config.split(/\r?\n/)
  const start = lines.findIndex((line) => tomlTableName(line) === WORKER_MCP_TOML_TABLE)
  if (start < 0) throw new Error(`Grok config has no ${WORKER_MCP_TOML_TABLE} table`)
  const following = lines.slice(start + 1)
  const end = following.findIndex((line) => tomlTableName(line) !== null)
  const section = end < 0 ? following : following.slice(0, end)
  const value = (key: string): unknown => {
    const match = section.find((line) => new RegExp(`^\\s*${key}\\s*=`).test(line))
    if (!match) return undefined
    return JSON.parse(match.slice(match.indexOf('=') + 1).trim())
  }
  const command = value('command')
  const args = value('args') ?? []
  if (
    typeof command !== 'string' ||
    !Array.isArray(args) ||
    args.some((arg) => typeof arg !== 'string')
  ) {
    throw new Error(`Grok ${WORKER_MCP_SERVER_NAME} command or args are malformed`)
  }
  return [command, ...args]
}

/**
 * Replace any user-registered bottega-ask table (and its subtables) with one built
 * from the running binary. Grok reads bottega-ask only from its config file, and a
 * one-time registration goes stale when the entrypoint moves or bun is upgraded.
 */
function withLiveGrokAskServer(config: string, command: string[]): string {
  const kept = withoutRegisteredOrchAskServer(config)
  const section = [
    `[${WORKER_MCP_TOML_TABLE}]`,
    `command = ${JSON.stringify(command[0])}`,
    `args = ${JSON.stringify(command.slice(1))}`,
    'enabled = true',
  ].join('\n')
  return `${kept.trimEnd()}\n\n${section}\n`
}

/** Choose the Grok bottega-ask command from the sandbox this turn launches in. */
export function grokAskServerCommand(sandbox: RunSandbox): string[] {
  return bottegaEntryArgv(sandbox === 'srt' ? 'ask-proxy' : 'ask-server')
}

/** Point a Grok run's bottega-ask at the command for its launch sandbox. */
export function grokSandboxConfig(config: string, sandbox: RunSandbox): string {
  return withLiveGrokAskServer(config, grokAskServerCommand(sandbox))
}

/** Prepare the MCP home and visible scope line only for Grok. */
export function prepareProjectGrokMcpScope(
  agent: string,
  runDir: string,
  names: string[],
  allowed: string[] | undefined,
  header: string | null,
  sandbox: RunSandbox,
): { environment: Record<string, string>; header: string | null } {
  if (agent !== 'grok') return { environment: {}, header }
  const disabled = disabledProjectMcpServers(names, allowed)
  const line = disabled.length
    ? `MCP scope: withheld ${disabled.join(', ')} (not in workerMcpServers)`
    : null
  return {
    environment: prepareGrokMcpHome(runDir, disabled, join(homedir(), '.grok'), sandbox),
    header: header && line ? `${header}\n${line}` : (header ?? line),
  }
}

/** Prepare Grok's host-run MCP state without copying its long-lived credential. */
export function prepareGrokMcpHome(
  runDir: string,
  disabled: string[],
  source: string,
  sandbox: RunSandbox,
): Record<string, string> {
  ensurePrivateDirectory(runDir)
  const authSource = join(source, 'auth.json')
  const authTarget = join(runDir, 'auth.json')
  if (existsSync(authSource) && !existsSync(authTarget)) symlinkSync(authSource, authTarget)

  const configTarget = join(runDir, 'config.toml')
  let config: string
  if (!existsSync(configTarget)) {
    const configSource = join(source, 'config.toml')
    config = existsSync(configSource) ? readFileSync(configSource, 'utf8') : ''
    const topLevel = config.split(/^\s*\[/m, 1)[0] ?? ''
    if (/^\s*disabled_mcp_servers\s*=/m.test(topLevel)) {
      throw new Error(`disabled_mcp_servers is already declared in ${configSource}`)
    }
    config = `disabled_mcp_servers = ${JSON.stringify(disabled)}\n\n${config}`
  } else {
    config = readFileSync(configTarget, 'utf8')
  }
  writeFileSync(configTarget, grokSandboxConfig(config, sandbox), {
    mode: 0o600,
  })
  chmodSync(configTarget, 0o600)
  return { GROK_HOME: runDir, GROK_DISABLE_AUTOUPDATER: '1' }
}

function prepareGrokSandboxHome(
  runDir: string,
  operatorHome: string,
  sandbox: RunSandbox,
): Record<string, string> {
  ensurePrivateDirectory(runDir)
  const authSource = join(operatorHome, '.grok', 'auth.json')
  const authTarget = join(runDir, 'auth.json')
  if (existsSync(authSource) && !existsSync(authTarget)) symlinkSync(authSource, authTarget)

  const configSource = join(operatorHome, '.grok', 'config.toml')
  const configTarget = join(runDir, 'config.toml')
  const config = existsSync(configTarget)
    ? readFileSync(configTarget, 'utf8')
    : existsSync(configSource)
      ? readFileSync(configSource, 'utf8')
      : ''
  writeFileSync(configTarget, grokSandboxConfig(config, sandbox), {
    mode: 0o600,
  })
  chmodSync(configTarget, 0o600)
  return { GROK_HOME: runDir, GROK_DISABLE_AUTOUPDATER: '1' }
}

const OMITTED_WORKER_HOME_ENTRIES = new Set(['.claude', '.claude.json', '.codex', '.grok'])

function pathEntryExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

function ensurePrivateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const entry = lstatSync(path)
  if (!entry.isDirectory() || entry.isSymbolicLink()) {
    throw new Error(`worker home refusal: ${path} is not an owned directory; remove it and retry`)
  }
  const uid = process.getuid?.()
  if (uid !== undefined && entry.uid !== uid) {
    throw new Error(
      `worker home refusal: ${path} is not owned by the current user; fix ownership and retry`,
    )
  }
  chmodSync(path, 0o700)
}

function exposesOmittedWorkerSource(path: string, operatorHome: string): boolean {
  let real: string
  let realOperatorHome: string
  try {
    real = realpathSync(path)
    realOperatorHome = realpathSync(operatorHome)
  } catch {
    return false
  }
  for (const name of OMITTED_WORKER_HOME_ENTRIES) {
    if (isAtOrBelow(real, resolve(realOperatorHome, name))) return true
  }
  try {
    return readdirSync(real).some((name) => OMITTED_WORKER_HOME_ENTRIES.has(name))
  } catch {
    return false
  }
}

/** Mirror ordinary operator tooling into a chain home without exposing harness canon. */
export function prepareWorkerHomeMirror(runDir: string, operatorHome: string): string {
  const targetHome = join(runDir, 'home')
  let entries: string[]
  try {
    entries = readdirSync(operatorHome)
  } catch (error) {
    throw new Error(
      `worker HOME refusal: could not list ${operatorHome}: ${String((error as Error).message ?? error)}; set HOME to a readable operator home and retry`,
    )
  }
  ensurePrivateDirectory(runDir)
  ensurePrivateDirectory(targetHome)
  const targetClaudeHome = join(targetHome, '.claude')
  ensurePrivateDirectory(targetClaudeHome)
  const legacyEnvFile = join(targetClaudeHome, '.env')
  const legacyEntry = lstatSync(legacyEnvFile, { throwIfNoEntry: false })
  if (legacyEntry?.isSymbolicLink() || legacyEntry?.isFile()) unlinkSync(legacyEnvFile)
  else if (legacyEntry) {
    throw new Error(
      `worker home refusal: ${legacyEnvFile} is not a legacy file or symlink; remove it and retry`,
    )
  }
  for (const name of entries) {
    if (OMITTED_WORKER_HOME_ENTRIES.has(name)) continue
    if (exposesOmittedWorkerSource(join(operatorHome, name), operatorHome)) continue
    const target = join(targetHome, name)
    if (!pathEntryExists(target)) symlinkSync(join(operatorHome, name), target)
  }
  return targetHome
}

function codexConfigRefusal(path: string): Error {
  return new Error(
    `Codex worker home refusal: ${path} is not a regular non-symlink file owned by this user; remove the run's Codex home and retry`,
  )
}

function secureCodexConfig(configSource: string, configTarget: string): void {
  const expected = lstatSync(configTarget, { throwIfNoEntry: false })
  if (!expected) {
    const config = withoutRegisteredOrchAskServer(
      existsSync(configSource) ? readFileSync(configSource, 'utf8') : '',
    )
    let descriptor: number
    try {
      descriptor = createNoFollowFile(configTarget)
    } catch {
      throw codexConfigRefusal(configTarget)
    }
    try {
      writeFileSync(descriptor, config)
      fchmodSync(descriptor, 0o600)
    } finally {
      closeSync(descriptor)
    }
    return
  }

  const userId = process.getuid?.()
  if (
    expected.isSymbolicLink() ||
    !expected.isFile() ||
    userId === undefined ||
    expected.uid !== userId
  )
    throw codexConfigRefusal(configTarget)

  let descriptor: number
  try {
    descriptor = openSync(configTarget, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
  } catch {
    throw codexConfigRefusal(configTarget)
  }
  try {
    const opened = fstatSync(descriptor)
    if (
      !opened.isFile() ||
      opened.uid !== userId ||
      opened.dev !== expected.dev ||
      opened.ino !== expected.ino
    )
      throw codexConfigRefusal(configTarget)
    fchmodSync(descriptor, 0o600)
  } finally {
    closeSync(descriptor)
  }
}

/** Prepare one persistent Codex home for every turn in a conversation chain. */
export function prepareCodexHome(
  runDir: string,
  environment: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const operatorHome = environment.HOME
  const source = environment.CODEX_HOME
    ? resolve(environment.CODEX_HOME)
    : operatorHome
      ? join(resolve(operatorHome), '.codex')
      : null
  if (!source) {
    throw new Error(
      'Codex worker home refusal: HOME and CODEX_HOME are unset; set HOME to the operator home or CODEX_HOME to the authenticated Codex home and retry',
    )
  }
  const authSource = join(source, 'auth.json')
  if (!existsSync(authSource)) {
    throw new Error(
      `Codex worker home refusal: ${authSource} is absent; run codex login for that home and retry`,
    )
  }
  const configSource = join(source, 'config.toml')
  const targetHome = join(runDir, 'codex')
  ensurePrivateDirectory(runDir)
  ensurePrivateDirectory(targetHome)
  const authTarget = join(targetHome, 'auth.json')
  // Codex rotates refresh tokens, so the chain must share the operator credential file.
  if (!existsSync(authTarget)) symlinkSync(authSource, authTarget)
  const configTarget = join(targetHome, 'config.toml')
  secureCodexConfig(configSource, configTarget)
  return { CODEX_HOME: targetHome }
}

/** Grok's mirrored HOME links the operator env file into the worker home. */
export function workerHomeLinksEnvFile(harness: string): boolean {
  return harness === 'grok'
}

/**
 * Put vendor session state under this chain's writable directory. Codex and
 * Grok receive isolated harness homes; Grok also receives a mirrored HOME that
 * excludes every harness home. Qwen receives only its non-secret user settings.
 */
export function prepareSandboxHome(
  agent: string,
  runDir: string,
  environment: NodeJS.ProcessEnv = process.env,
  sandbox: RunSandbox,
): Record<string, string> {
  if (agent === 'codex') return prepareCodexHome(runDir, environment)
  if (workerHomeLinksEnvFile(agent)) {
    const operatorHome = environment.HOME
    if (!operatorHome) {
      throw new Error(
        'worker HOME refusal: HOME is unset; set HOME to a readable operator home and retry',
      )
    }
    const home = prepareWorkerHomeMirror(runDir, resolve(operatorHome))
    return { ...prepareGrokSandboxHome(runDir, resolve(operatorHome), sandbox), HOME: home }
  }
  if (agent === 'qwen36-qwencli') {
    const qwenDir = join(runDir, '.qwen')
    ensurePrivateDirectory(runDir)
    ensurePrivateDirectory(qwenDir)
    for (const name of ['settings.json', 'output-language.md']) {
      const source = join(homedir(), '.qwen', name)
      const target = join(qwenDir, name)
      if (existsSync(source) && !existsSync(target)) symlinkSync(source, target)
    }
    return { HOME: runDir }
  }
  if (sandbox === 'srt') {
    const home = runWorkerHomeDir(runDir)
    ensurePrivateDirectory(home)
    return { HOME: home }
  }
  ensurePrivateDirectory(runDir)
  return {}
}

/** Remove only a chain directory first created by a failed launch attempt. */
export function removeNewSandboxHomeAfterFailure(runDir: string, existedBefore: boolean): void {
  if (!existedBefore) rmSync(runDir, { recursive: true, force: true })
}
