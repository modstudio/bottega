// concern: preserve generated SSH permission rule ownership across settings applies
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveStateRoot, type StateEnvironment } from '../../../shared/state-directory.ts'
import type { OwnedSettings } from '../../../shared/stored-settings.ts'
import { writeCacheFile } from '../config/atomic-cache-file.ts'
import { sshApprovalRules } from '../ssh/ssh-approval-rules.ts'
import { readSshApprovalHosts } from '../ssh/ssh-hosts-file.ts'
import { readMetadata } from '../ssh/ssh-open-policy.ts'
import { isPlainObject, permissionLists } from './settings.ts'

function ledgerPath(env: StateEnvironment) {
  return join(resolveStateRoot(env), 'ssh-approval-rules.json')
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

export function readRecordedSshRules(env: StateEnvironment) {
  const path = ledgerPath(env)
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077)
      throw new Error('expected an owner-only regular file')
    const rules: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!Array.isArray(rules) || rules.some((rule) => typeof rule !== 'string'))
      throw new Error('expected a list of rules')
    return { rules: rules as string[], detail: undefined }
  } catch (error) {
    if (missing(error)) return { rules: [], detail: undefined }
    return { rules: [], detail: `SSH approval rule state unavailable at ${path}: ${String(error)}` }
  }
}

function withAsk(settings: OwnedSettings, ask: readonly string[]): OwnedSettings {
  const permissions = isPlainObject(settings.permissions) ? { ...settings.permissions } : {}
  if (ask.length) permissions.ask = ask
  else delete permissions.ask
  return { ...settings, permissions }
}

export function withoutRecordedSshRules(settings: OwnedSettings, recorded: readonly string[]) {
  if (!recorded.length) return settings
  const ask = permissionLists(settings.permissions).ask
  const remaining = ask.filter((rule) => !recorded.includes(rule))
  return remaining.length === ask.length ? settings : withAsk(settings, remaining)
}

export function planSettingsSshApprovals(
  settings: OwnedSettings,
  recorded: ReturnType<typeof readRecordedSshRules>,
  env: StateEnvironment,
) {
  let rules: string[]
  const details = [recorded.detail]
  try {
    const file = readSshApprovalHosts(env)
    rules = file ? sshApprovalRules(readMetadata(file.text)) : []
  } catch (error) {
    rules = recorded.rules
    details.push(`SSH approval host metadata unavailable: ${String(error)}`)
  }
  const existing = permissionLists(settings.permissions).ask
  const generated = rules.filter((rule) => !existing.includes(rule))
  const changed =
    recorded.detail !== undefined || JSON.stringify(recorded.rules) !== JSON.stringify(generated)
  return {
    settings: generated.length ? withAsk(settings, [...existing, ...generated]) : settings,
    details: details.filter((value): value is string => value !== undefined),
    apply<T>(write: () => T): T {
      if (!changed) return write()
      writeCacheFile(ledgerPath(env), [...new Set([...recorded.rules, ...generated])])
      const result = write()
      writeCacheFile(ledgerPath(env), generated)
      return result
    },
  }
}
