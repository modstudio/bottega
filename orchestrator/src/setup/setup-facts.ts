// concern: setup-facts
/** Owns read-only machine setup facts. Must not know the store, registered agents, routing, or CLI grammar. */
import { existsSync } from 'node:fs'
import { which } from 'bun'
import type { ConfigEnvironment } from '../../../shared/config-directory.ts'
import { type InstallationKind, installationIdentity } from '../../../shared/install-root.ts'
import { KEYSTORE_DEFAULT, type Keystore } from '../../../shared/key-store-constants.ts'
import { keychainPlatform, type UsableKeychainProbeResult } from '../../../shared/keychain.ts'
import {
  type MachineLevel,
  type MachineValueSource,
  readMachineFileValue,
  readMachineValueWithSource,
} from '../../../shared/machine-config.ts'
import { recordApiConfigured, resolveRecordApiUrl } from '../../../shared/record-api-url.ts'
import { readRecordSessionStamp } from '../../../shared/record-session.ts'
import { runAgentAuthCheck } from '../agent/agent-auth.ts'
import {
  type CliVersionCapture,
  captureCliVersion,
  capturedCliVersion,
  cliVersionAt,
} from '../agent/cli-version.ts'
import { localReachable } from '../agent/model-host.ts'
import { unreadableSetupKeychain } from '../config/keystore-refusals.ts'
import { probeSetupKeychain } from '../config/setup-keychain-probe.ts'
import { decideSetupKeystore } from '../config/setup-keystore-policy.ts'
import { sandboxRuntimeAvailability } from '../sandbox/sandbox-runtime.ts'
import { type DockerSetupFact, gatherDockerSetupFact } from './docker-prerequisites.ts'
import { harnessInstallPrerequisiteAvailability } from './harness-install-prerequisites.ts'
import type { HostPrerequisiteFacts, LinuxHostFacts } from './linux-host-notices.ts'
import { resolveSetupClaudeMcpBin } from './setup-claude-mcp-bin.ts'
import { classifyGitHubAuthStatus } from './setup-gh-sign-in.ts'
import {
  captureHarnessMcpFacts,
  HARNESS_MCP_CATALOGUE,
  type HarnessMcpFacts,
  type HarnessName,
  harnessMcpServers,
  type SetupCommandRunner,
  stableMcpServers,
} from './setup-mcp.ts'
import type { ScheduleSetupFact } from './setup-schedule-policy.ts'
import {
  gatherInstalledRetiredScheduleLabels,
  gatherScheduleLingerFact,
  gatherScheduleSetupFacts,
  gatherScheduleUserFact,
  scheduleUserManagerAvailable,
} from './setup-schedule-runtime.ts'
import { gatherSetupSettingsFact, type SetupSettingsFact } from './setup-settings-fact.ts'
import { isWslProcVersion, procVersion } from './wsl-systemd-remedy.ts'

const COMMAND_TIMEOUT_MS = 3_000

export type { HarnessName } from './setup-mcp.ts'
export const KNOWN_HARNESSES = Object.keys(HARNESS_MCP_CATALOGUE) as HarnessName[]

type SetupAuthState = 'signed-in' | 'signed-out' | 'unknown'

export type CommandCapture = CliVersionCapture

export type SetupFactsCapture = {
  machineLevel: MachineLevel | null
  globalUse?: 'on' | 'off' | null
  keystore?: {
    value: Keystore
    source: MachineValueSource
    keychainUsable: boolean | null
  }
  installationKind?: InstallationKind | null
  schedules?: ScheduleSetupFact[] | null
  installedRetiredScheduleLabels?: string[]
  scheduleManager?: boolean | null
  scheduleLinger?: boolean | null
  scheduleUser?: string | null
  hostPrerequisites?: HostPrerequisiteFacts | null
  recordApiUrl: string
  recordApiConfigured: boolean
  platform: NodeJS.Platform
  arch: NodeJS.Architecture
  wsl: boolean
  bun: { path: string; version: string }
  node: { path: string | null; version: CommandCapture | null }
  git: { path: string | null; version: CommandCapture | null }
  gh: { path: string | null; version: CommandCapture | null; auth: CommandCapture | null }
  harnesses: Record<
    HarnessName,
    {
      path: string | null
      mcpPath?: string | null
      version: CommandCapture | null
      auth: SetupAuthState
      mcp?: HarnessMcpFacts
    }
  >
  harnessInstallPrerequisites?: Record<string, boolean>
  localModelHost: Awaited<ReturnType<typeof localReachable>>
  sandboxRuntime: Awaited<ReturnType<typeof sandboxRuntimeAvailability>>
  docker?: DockerSetupFact | null
  settings?: SetupSettingsFact
}

export type SetupFacts = {
  machineLevel: MachineLevel | null
  globalUse: 'on' | 'off' | null
  keystore: {
    value: Keystore
    source: MachineValueSource
    keychainUsable: boolean | null
  }
  installationKind: InstallationKind | null
  schedules: ScheduleSetupFact[] | null
  installedRetiredScheduleLabels: string[]
  scheduleManager: boolean | null
  scheduleLinger: boolean | null
  scheduleUser: string | null
  hostPrerequisites: HostPrerequisiteFacts | null
  recordApiUrl: string
  recordApiConfigured: boolean
  os: { platform: NodeJS.Platform; arch: NodeJS.Architecture; wsl: boolean }
  bun: { path: string; version: string }
  node: { path: string | null; version: string | null }
  git: { path: string | null; version: string | null }
  gh: { path: string | null; version: string | null; loggedIn: boolean }
  harnesses: Record<
    HarnessName,
    {
      path: string | null
      mcpPath: string | null
      version: string | null
      auth: SetupAuthState
      mcp: HarnessMcpFacts | null
    }
  >
  harnessInstallPrerequisites: Record<string, boolean>
  localModelHost: Awaited<ReturnType<typeof localReachable>>
  sandboxRuntime: Awaited<ReturnType<typeof sandboxRuntimeAvailability>>
  docker: DockerSetupFact | null
  settings: SetupSettingsFact
}

export function classifySetupFacts(capture: SetupFactsCapture): SetupFacts {
  return {
    machineLevel: capture.machineLevel,
    globalUse: capture.globalUse ?? null,
    keystore: capture.keystore ?? {
      value: KEYSTORE_DEFAULT,
      source: { kind: 'default' },
      keychainUsable: null,
    },
    installationKind: capture.installationKind ?? null,
    schedules: capture.schedules === undefined ? [] : capture.schedules,
    installedRetiredScheduleLabels: capture.installedRetiredScheduleLabels ?? [],
    scheduleManager: capture.scheduleManager ?? null,
    scheduleLinger: capture.scheduleLinger ?? null,
    scheduleUser: capture.scheduleUser ?? null,
    hostPrerequisites: capture.hostPrerequisites ?? null,
    recordApiUrl: capture.recordApiUrl,
    recordApiConfigured: capture.recordApiConfigured,
    os: {
      platform: capture.platform,
      arch: capture.arch,
      wsl: capture.wsl,
    },
    bun: capture.bun,
    node: { path: capture.node.path, version: capturedCliVersion(capture.node.version) },
    git: { path: capture.git.path, version: capturedCliVersion(capture.git.version) },
    gh: {
      path: capture.gh.path,
      version: capturedCliVersion(capture.gh.version),
      loggedIn:
        capture.gh.auth !== null && classifyGitHubAuthStatus(capture.gh.auth) === 'signed-in',
    },
    harnesses: Object.fromEntries(
      KNOWN_HARNESSES.map((name) => [
        name,
        {
          path: capture.harnesses[name].path,
          mcpPath: capture.harnesses[name].mcpPath ?? capture.harnesses[name].path,
          version: capturedCliVersion(capture.harnesses[name].version),
          auth: capture.harnesses[name].auth,
          mcp: capture.harnesses[name].mcp ?? null,
        },
      ]),
    ) as SetupFacts['harnesses'],
    harnessInstallPrerequisites: capture.harnessInstallPrerequisites ?? {},
    localModelHost: capture.localModelHost,
    sandboxRuntime: capture.sandboxRuntime,
    docker: capture.docker ?? null,
    settings: capture.settings ?? {
      state: 'waiting-for-sign-in',
      hooks: [],
      subagents: { blocking: 'off', source: 'default' },
    },
  }
}

function runCommand(argv: string[]): CommandCapture {
  try {
    const child = Bun.spawnSync(argv, {
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: COMMAND_TIMEOUT_MS,
    })
    return {
      exitCode: child.exitCode,
      stdout: child.stdout.toString(),
      stderr: child.stderr.toString(),
      timedOut: child.exitedDueToTimeout === true,
      error: null,
    }
  } catch (error) {
    return {
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function versionCapture(path: string | null): CommandCapture | null {
  return path ? captureCliVersion(path) : null
}

/** Gather bounded, read-only observations without consulting agent registration rows. */
function desiredServers(harness: HarnessName) {
  return stableMcpServers().filter((server) => harnessMcpServers(harness).includes(server.name))
}

/** The install level stored in machine.toml, or null when the machine has never chosen one. */
export function readSetupMachineLevel(): MachineLevel | null {
  return (readMachineFileValue('machine.level') as MachineLevel | undefined) ?? null
}

function readSetupGlobalUse(): 'on' | 'off' | null {
  return (readMachineFileValue('machine.global_use') as 'on' | 'off' | undefined) ?? null
}

export function gatherKeystoreSetupFact(
  environment: ConfigEnvironment = process.env,
  platform: string = keychainPlatform(),
  probe: () => UsableKeychainProbeResult = () => probeSetupKeychain(environment),
): SetupFacts['keystore'] {
  const resolved = readMachineValueWithSource('machine.keystore', environment)
  const selected = { ...resolved, value: resolved.value as Keystore }
  if (selected.value === 'file') return { ...selected, keychainUsable: null }
  const decision = decideSetupKeystore(
    platform,
    selected.source.kind === 'default',
    probe(),
    readRecordSessionStamp(environment),
  )
  if (decision.kind === 'refuse') throw unreadableSetupKeychain(platform, decision.failure)
  return { ...selected, keychainUsable: decision.kind === 'keychain' }
}

export async function gatherDockerFactWhenRequired(
  required: boolean,
  gather: () => Promise<DockerSetupFact> = gatherDockerSetupFact,
): Promise<DockerSetupFact | null> {
  return required ? gather() : null
}

/** The running installation's kind, or null when its identity is unreadable; doctor reports why. */
function readInstallationKind(): InstallationKind | null {
  try {
    return installationIdentity(import.meta.dir, {}).kind
  } catch {
    return null
  }
}

type LinuxHostFactReaders = {
  platform?: NodeJS.Platform
  procVersion?: () => string | null
  installationKind?: () => InstallationKind | null
  machineLevel?: () => MachineLevel | null
  schedules?: () => ScheduleSetupFact[]
  scheduleManager?: (platform: NodeJS.Platform) => boolean
  scheduleLinger?: () => boolean | null
  scheduleUser?: () => string | null
  prerequisites?: () => HostPrerequisiteFacts | null
  relativePathsRequired?: () => boolean | null
}

function readOrUnknown<T>(read: () => T, unknown: T): T {
  try {
    return read()
  } catch {
    return unknown
  }
}

function ghPrChecksBucket(ghPath: string | null): boolean | null {
  if (ghPath === null) return null
  const run = runCommand([ghPath, 'pr', 'checks', '--help'])
  return run.exitCode === 0 ? `${run.stdout}\n${run.stderr}`.includes('bucket') : null
}

function gitConfigIsSet(gitPath: string, key: string): boolean | null {
  const run = runCommand([gitPath, 'config', key])
  if (run.exitCode === 0) return run.stdout.trim() !== ''
  return run.exitCode === 1 ? false : null
}

function clockSynchronized(): boolean | null {
  const path = which('timedatectl', { PATH: process.env.PATH })
  if (path === null) return null
  const run = runCommand([path, 'show', '-p', 'NTPSynchronized', '--value'])
  if (run.exitCode !== 0) return null
  const answer = run.stdout.trim()
  return answer === 'yes' ? true : answer === 'no' ? false : null
}

/** Read-only host observations behind the prerequisite table; each command is bounded by COMMAND_TIMEOUT_MS. */
function gatherHostPrerequisiteFacts(relativePathsRequired: boolean | null): HostPrerequisiteFacts {
  const path = (name: string) => which(name, { PATH: process.env.PATH })
  const gitPath = path('git')
  const ghPath = path('gh')
  return {
    gitPath,
    gitVersion: cliVersionAt(gitPath),
    relativePathsRequired,
    ghPath,
    ghPrChecksBucket: ghPrChecksBucket(ghPath),
    gitIdentity: gitPath
      ? (() => {
          const name = gitConfigIsSet(gitPath, 'user.name')
          const email = gitConfigIsSet(gitPath, 'user.email')
          return name === null || email === null ? null : { name, email }
        })()
      : null,
    gitleaksPath: path('gitleaks'),
    plistutilPath: path('plistutil'),
    clockSynchronized: clockSynchronized(),
  }
}

/** Gather only the host observations shared by setup and Linux doctor. */
export function gatherLinuxHostFacts(readers: LinuxHostFactReaders = {}): LinuxHostFacts {
  const platform = readers.platform ?? process.platform
  const installationKind = readOrUnknown(readers.installationKind ?? readInstallationKind, null)
  const distribution = installationKind === 'distribution'
  return {
    platform,
    wsl:
      platform === 'linux' &&
      isWslProcVersion(readOrUnknown(readers.procVersion ?? procVersion, null)),
    installationKind,
    machineLevel: readOrUnknown(readers.machineLevel ?? readSetupMachineLevel, null),
    schedules: distribution
      ? readOrUnknown(readers.schedules ?? gatherScheduleSetupFacts, null)
      : [],
    scheduleManager:
      distribution && platform === 'linux'
        ? readOrUnknown(
            () => (readers.scheduleManager ?? scheduleUserManagerAvailable)(platform),
            null,
          )
        : null,
    scheduleLinger: distribution
      ? readOrUnknown(readers.scheduleLinger ?? gatherScheduleLingerFact, null)
      : null,
    scheduleUser: distribution
      ? readOrUnknown(readers.scheduleUser ?? gatherScheduleUserFact, null)
      : null,
    prerequisites:
      platform === 'linux'
        ? readOrUnknown(
            readers.prerequisites ??
              (() =>
                gatherHostPrerequisiteFacts(
                  readOrUnknown(readers.relativePathsRequired ?? (() => null), null),
                )),
            null,
          )
        : null,
  }
}

export async function gatherSetupFacts(
  registrationRunner?: SetupCommandRunner,
  dockerRequired = false,
  relativePathsRequired: boolean | null = null,
): Promise<SetupFacts> {
  const linuxHost = gatherLinuxHostFacts({ relativePathsRequired: () => relativePathsRequired })
  const gitPath = which('git', { PATH: process.env.PATH })
  const ghPath = which('gh', { PATH: process.env.PATH })
  const nodePath = which('node', { PATH: process.env.PATH })
  const harnesses = Object.fromEntries(
    await Promise.all(
      KNOWN_HARNESSES.map(async (name) => {
        const path = which(name, { PATH: process.env.PATH })
        const mcpPath = name === 'claude' ? resolveSetupClaudeMcpBin(path) : path
        const auth =
          path && (name === 'codex' || name === 'grok') ? await runAgentAuthCheck(name, path) : null
        return [
          name,
          {
            path,
            mcpPath,
            version: versionCapture(path),
            auth: auth?.status === 'ready' ? 'signed-in' : (auth?.status ?? 'unknown'),
            mcp: path
              ? captureHarnessMcpFacts(
                  name,
                  mcpPath!,
                  desiredServers(name),
                  registrationRunner,
                  existsSync,
                  (command) => which(command, { PATH: process.env.PATH }),
                )
              : undefined,
          },
        ]
      }),
    ),
  ) as SetupFactsCapture['harnesses']
  const harnessInstallPrerequisites = harnessInstallPrerequisiteAvailability(process.platform)
  return classifySetupFacts({
    machineLevel: linuxHost.machineLevel,
    globalUse: readSetupGlobalUse(),
    keystore: gatherKeystoreSetupFact(),
    installationKind: linuxHost.installationKind,
    schedules: linuxHost.schedules,
    installedRetiredScheduleLabels: gatherInstalledRetiredScheduleLabels(),
    scheduleManager: linuxHost.scheduleManager,
    scheduleLinger: linuxHost.scheduleLinger,
    scheduleUser: linuxHost.scheduleUser,
    hostPrerequisites: linuxHost.prerequisites ?? null,
    recordApiUrl: resolveRecordApiUrl(),
    recordApiConfigured: recordApiConfigured(),
    platform: linuxHost.platform,
    arch: process.arch,
    wsl: linuxHost.wsl,
    bun: { path: process.execPath, version: Bun.version },
    node: { path: nodePath, version: versionCapture(nodePath) },
    git: { path: gitPath, version: versionCapture(gitPath) },
    gh: {
      path: ghPath,
      version: versionCapture(ghPath),
      auth: ghPath ? runCommand([ghPath, 'auth', 'status', '--hostname', 'github.com']) : null,
    },
    harnesses,
    harnessInstallPrerequisites,
    localModelHost: await localReachable(),
    sandboxRuntime: await sandboxRuntimeAvailability(),
    docker: await gatherDockerFactWhenRequired(dockerRequired),
    settings: await gatherSetupSettingsFact(),
  })
}
