// concern: preserve generated SSH permission rule ownership across settings applies
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  resolveStatePaths,
  resolveStateRoot,
  type StateEnvironment,
} from '../../../shared/state-directory.ts'
import type { OwnedSettings } from '../../../shared/stored-settings.ts'
import { tryKernelLease } from '../project/project-lock.ts'
import { sshApprovalRules } from '../ssh/ssh-approval-rules.ts'
import { managedSshFiles } from '../ssh/ssh-file-layout.ts'
import { readMetadata } from '../ssh/ssh-open-policy.ts'
import { isPlainObject, permissionLists } from './settings.ts'

export function trySettingsApplyLease(env: StateEnvironment) {
  const directory = resolveStatePaths(env).orchestratorDirectory
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  return tryKernelLease(join(directory, 'settings-apply.lock'), true)
}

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

export function readSshApprovalHosts(env: StateEnvironment) {
  if (!env.HOME) throw new Error('HOME required to read SSH approval hosts')
  const path = join(env.HOME, '.ssh', managedSshFiles.hosts)
  try {
    return readMetadata(readFileSync(path, 'utf8')).hosts
  } catch (error) {
    if (missing(error)) return []
    throw error
  }
}

function writeLedger(env: StateEnvironment, rules: readonly string[]) {
  const path = ledgerPath(env)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(rules)}\n`, { mode: 0o600, flag: 'wx' })
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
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
    rules = sshApprovalRules(readSshApprovalHosts(env))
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
      writeLedger(env, [...new Set([...recorded.rules, ...generated])])
      const result = write()
      writeLedger(env, generated)
      return result
    },
  }
}
