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
    const table = observe()
    const caller = classifyHarnessAncestry(process.ppid, table.error ? null : table.facts, env)
    if (caller.kind === 'terminal') return undefined
    if (caller.kind === 'refuse') return `SSH approval refused for ${login}: ${caller.reason}`
    const file = readSshApprovalHosts(env)
    const expected = file ? sshApprovalRules(readMetadata(file.text), login) : []
    const path = userSettingsPath(claudeHomeFromEnvironment(env))
    const actual = new Set(permissionLists(readSettingsFile(path).owned.permissions).ask)
    if (expected.length && expected.every((rule) => actual.has(rule))) return undefined
  } catch {
    // Incomplete evidence uses the same remedy as missing rules.
  }
  return `SSH approval could not be established for ${login}. Run ${PLATFORM_SLUG} machine settings apply and retry.`
}
