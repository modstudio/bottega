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

type RuleTimes = Record<string, number | null>

function ruleTimes(value: unknown, legacyMtimeMs: number): RuleTimes {
  if (Array.isArray(value) && value.every((rule) => typeof rule === 'string'))
    return Object.fromEntries(value.map((rule) => [rule, legacyMtimeMs]))
  if (
    isPlainObject(value) &&
    Object.values(value).every(
      (time) => time === null || (Number.isFinite(time) && Number(time) > 0),
    )
  )
    return value as RuleTimes
  throw new Error('expected SSH approval rule times or a list of rules')
}

export function readRecordedSshRules(env: StateEnvironment) {
  const path = ledgerPath(env)
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077)
      throw new Error('expected an owner-only regular file')
    const times = new Map(
      Object.entries(ruleTimes(JSON.parse(readFileSync(path, 'utf8')), stat.mtimeMs)),
    )
    return { rules: [...times.keys()], times, detail: undefined }
  } catch (error) {
    return {
      rules: [],
      times: new Map<string, number | null>(),
      detail: missing(error)
        ? undefined
        : `SSH approval rule state unavailable at ${path}: ${String(error)}`,
    }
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
    recorded.detail !== undefined ||
    JSON.stringify(recorded.rules) !== JSON.stringify(generated) ||
    generated.some((rule) => recorded.times.get(rule) === null)
  return {
    settings: generated.length ? withAsk(settings, [...existing, ...generated]) : settings,
    details: details.filter((value): value is string => value !== undefined),
    apply<T>(write: () => T): T {
      if (!changed) return write()
      const kept = new Map(generated.map((rule) => [rule, recorded.times.get(rule) ?? null]))
      // Changed rules stay unproven if apply stops between the two writes.
      const pending = Object.fromEntries(recorded.rules.map((rule) => [rule, null]))
      writeCacheFile(ledgerPath(env), { ...pending, ...Object.fromEntries(kept) })
      const result = write()
      const writtenAt = Date.now()
      writeCacheFile(
        ledgerPath(env),
        Object.fromEntries([...kept].map(([rule, time]) => [rule, time ?? writtenAt])),
      )
      return result
    },
  }
}
