// concern: decide whether a managed SSH connection may proceed
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { isWorkerEnvironment } from '../../../shared/caller-classification.ts'
import type { StateEnvironment } from '../../../shared/state-directory.ts'
import { classifyHarnessAncestry } from '../harness-session/harness-session-decision.ts'
import { processTableSnapshot } from '../resources/process-inventory.ts'
import { permissionLists } from '../settings/settings.ts'
import {
  claudeHomeFromEnvironment,
  readSettingsFile,
  userSettingsPath,
} from '../settings/settings-files.ts'
import { readRecordedSshRules } from '../settings/settings-ssh-approvals.ts'
import { sshApprovalRules } from './ssh-approval-rules.ts'
import { readSshApprovalHosts } from './ssh-hosts-file.ts'
import { parseSshDestination, readMetadata } from './ssh-open-policy.ts'

export function sshApprovalRefusal(
  login: string,
  env: StateEnvironment = process.env,
  observe = processTableSnapshot,
): string | undefined {
  if (isWorkerEnvironment(env)) return 'SSH approval cannot be given inside a worker run'
  if (!parseSshDestination(login, { requireUser: true })) return 'Invalid SSH approval destination'
  try {
    const sampledAt = Date.now()
    const table = observe()
    const caller = classifyHarnessAncestry(process.ppid, table.error ? null : table.facts, env)
    if (caller.kind === 'terminal') return undefined
    if (caller.kind === 'refuse') return `SSH approval refused for ${login}: ${caller.reason}`
    const file = readSshApprovalHosts(env)
    const expected = file ? sshApprovalRules(readMetadata(file.text), login) : []
    const path = userSettingsPath(claudeHomeFromEnvironment(env))
    // Another apply can rewrite both files. Rule times that moved around this read prove nothing.
    const before = readRecordedSshRules(env)
    const actual = new Set(permissionLists(readSettingsFile(path).owned.permissions).ask)
    const after = readRecordedSshRules(env)
    if (
      !before.detail &&
      !after.detail &&
      expected.length &&
      expected.every((rule) => actual.has(rule))
    ) {
      if (rulesPredateSession(expected, before.times, after.times, sampledAt, caller.ageSeconds))
        return undefined
      return `SSH approval rules for ${login} could not be established for this session because they are newer or their age is unknown. Start a new Claude Code session.`
    }
  } catch {
    // Incomplete evidence uses the same remedy as missing rules.
  }
  return `SSH approval could not be established for ${login}. Run ${PLATFORM_SLUG} machine settings apply and start a new Claude Code session.`
}

function rulesPredateSession(
  expected: string[],
  before: ReadonlyMap<string, number | null>,
  after: ReadonlyMap<string, number | null>,
  sampledAt: number,
  age: number | undefined,
) {
  if (age === undefined || !Number.isFinite(age) || age < 0) return false
  // ps reports whole seconds. Use the earliest possible start.
  const earliestStart = sampledAt - (age + 1) * 1_000
  return expected.every((rule) => {
    const time = before.get(rule)
    return (
      time === after.get(rule) && (time === undefined || (time !== null && time < earliestStart))
    )
  })
}
