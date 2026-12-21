// concern: linux-host-notices
/** Decides Linux host notices shared by setup and doctor. Pure: no host reads. */

import type { InstallationKind } from '../../../shared/install-root.ts'
import type { MachineLevel } from '../../../shared/machine-config.ts'
import { RECORD_TUNNEL_SCHEDULE_LABEL } from '../../../shared/schedule-policy.ts'
import type { SetupNotice } from './setup-notice-types.ts'
import type { ScheduleSetupFact } from './setup-schedule-policy.ts'
import { wslSystemdRemedy } from './wsl-systemd-remedy.ts'

/** What the host table reads; a null field is a fact the adapter could not observe. */
export type HostPrerequisiteFacts = {
  gitPath: string | null
  gitVersion: string | null
  /** True when a registered project's recipe sets relativePaths; null when no recipe was read. */
  relativePathsRequired: boolean | null
  ghPath: string | null
  /** Whether `gh pr checks --help` lists the `bucket` field `pr merge` reads; null when unreadable. */
  ghPrChecksBucket: boolean | null
  gitIdentity: { name: boolean; email: boolean } | null
  gitleaksPath: string | null
  plistutilPath: string | null
  clockSynchronized: boolean | null
}

export type LinuxHostFacts = {
  platform: NodeJS.Platform
  wsl: boolean
  installationKind: InstallationKind | null
  machineLevel: MachineLevel | null
  schedules: ScheduleSetupFact[] | null
  scheduleManager: boolean | null
  scheduleLinger: boolean | null
  scheduleUser: string | null
  prerequisites?: HostPrerequisiteFacts | null
}

const GIT_RELATIVE_PATHS_MINIMUM = '2.48.0'
export const GIT_CORE_PPA_REMEDY =
  'sudo add-apt-repository -y ppa:git-core/ppa && sudo apt-get update && sudo apt-get install -y git'
export const GH_APT_REMEDY =
  '(type -p wget >/dev/null || (sudo apt update && sudo apt-get install wget -y)) && sudo mkdir -p -m 755 /etc/apt/keyrings && wget -qO- https://cli.github.com/packages/githubcli-archive-keyring.gpg | sudo tee /etc/apt/keyrings/githubcli-archive-keyring.gpg > /dev/null && sudo chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | sudo tee /etc/apt/sources.list.d/github-cli.list > /dev/null && sudo apt update && sudo apt install -y gh'
export const GIT_IDENTITY_REMEDY =
  'git config --global user.name "<name>" && git config --global user.email "<email>"'
export const GITLEAKS_REMEDY =
  'download gitleaks_<version>_linux_<arm64|x64>.tar.gz and its checksums file from https://github.com/gitleaks/gitleaks/releases, check them with sha256sum -c, then install -m 755 gitleaks ~/.local/bin/gitleaks'
export const PLISTUTIL_REMEDY = 'sudo apt-get install -y --no-upgrade libplist-utils'
export const CLOCK_SYNC_REMEDY = 'sudo timedatectl set-ntp true'

/** True when dotted version `version` is at least `minimum`; compares numeric parts left to right. */
export function versionAtLeast(version: string, minimum: string): boolean {
  const have = version.split('.').map(Number)
  const need = minimum.split('.').map(Number)
  for (let index = 0; index < need.length; index += 1) {
    const difference = (have[index] ?? 0) - need[index]!
    if (difference !== 0) return difference > 0
  }
  return true
}

type PrerequisiteRow = (facts: HostPrerequisiteFacts) => SetupNotice | null

/**
 * The one Linux prerequisite table, for tools whose presence is judged by capability, version or
 * configuration; setup plan and doctor both read it. Rows report, never install. Missing-tool
 * notices for every platform stay in machineNotices (setup-engine.ts).
 */
const HOST_PREREQUISITE_ROWS: readonly PrerequisiteRow[] = [
  (facts) =>
    facts.relativePathsRequired === true &&
    facts.gitVersion !== null &&
    !versionAtLeast(facts.gitVersion, GIT_RELATIVE_PATHS_MINIMUM)
      ? {
          message: `git ${facts.gitVersion} is older than ${GIT_RELATIVE_PATHS_MINIMUM}, which a recipe that sets relativePaths needs for worktree add`,
          fix: GIT_CORE_PPA_REMEDY,
          blocking: false,
        }
      : null,
  (facts) => {
    if (facts.ghPath === null) return null
    if (facts.ghPrChecksBucket === null)
      return { message: 'gh pr merge support could not be read', fix: null, blocking: false }
    return facts.ghPrChecksBucket
      ? null
      : {
          message: 'gh is too old for pr merge: gh pr checks has no bucket field',
          fix: GH_APT_REMEDY,
          blocking: false,
        }
  },
  (facts) =>
    facts.gitPath !== null &&
    facts.gitIdentity !== null &&
    !(facts.gitIdentity.name && facts.gitIdentity.email)
      ? {
          message: `git ${facts.gitIdentity.name ? 'user.email' : 'user.name'} is not set, so a worker checkpoint commit fails`,
          fix: GIT_IDENTITY_REMEDY,
          blocking: false,
        }
      : null,
  (facts) =>
    facts.gitleaksPath === null
      ? {
          message: 'gitleaks is missing, so bun run check refuses',
          fix: GITLEAKS_REMEDY,
          blocking: false,
        }
      : null,
  (facts) =>
    facts.plistutilPath === null
      ? {
          message:
            'plistutil is missing, so the launchd template check leaves bun run check unchecked',
          fix: PLISTUTIL_REMEDY,
          blocking: false,
        }
      : null,
  (facts) =>
    facts.clockSynchronized === null
      ? {
          message: 'clock synchronization could not be read from timedatectl',
          fix: null,
          blocking: false,
        }
      : facts.clockSynchronized
        ? null
        : {
            message:
              'the system clock is not synchronized, so a release worker health check can misreport',
            fix: CLOCK_SYNC_REMEDY,
            blocking: false,
          },
]

export function schedulesRequired(facts: LinuxHostFacts): boolean {
  return (
    (facts.schedules ?? []).some(({ installed }) => installed) ||
    facts.machineLevel === 'full' ||
    facts.machineLevel === null
  )
}

function systemdLingerMessage(schedules: ScheduleSetupFact[]): string {
  return schedules.some(
    ({ label, installed }) => label === RECORD_TUNNEL_SCHEDULE_LABEL && installed,
  )
    ? 'systemd user timers and the record tunnel stop at logout because linger is off'
    : 'systemd user timers stop at logout because linger is off'
}

export function linuxHostNotices(facts: LinuxHostFacts): SetupNotice[] {
  if (facts.platform !== 'linux') return []
  const notices = facts.installationKind === 'distribution' ? scheduleNotices(facts) : []
  for (const row of HOST_PREREQUISITE_ROWS) {
    const notice = facts.prerequisites ? row(facts.prerequisites) : null
    if (notice) notices.push({ ...notice, prerequisite: true })
  }
  return notices
}

function scheduleNotices(facts: LinuxHostFacts): SetupNotice[] {
  const required = schedulesRequired(facts)
  const fix = required
    ? wslSystemdRemedy({
        os: { wsl: facts.wsl },
        scheduleManager: facts.scheduleManager,
      })
    : null
  const notices: SetupNotice[] = fix
    ? [{ message: 'systemd user manager is unavailable in WSL', fix, blocking: false }]
    : []
  if (facts.scheduleLinger === false && required) {
    notices.push({
      message: systemdLingerMessage(facts.schedules ?? []),
      fix: `loginctl enable-linger ${facts.scheduleUser ?? '<user>'}`,
      blocking: false,
    })
  }
  return notices
}
