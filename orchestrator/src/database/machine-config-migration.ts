// concern: retired machine configuration migration
/** Moves the former env-file settings into machine.toml without exposing their values. */

import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { type ConfigEnvironment, resolveConfigRoot } from '../../../shared/config-directory.ts'
import {
  MACHINE_CONFIG,
  type MachineConfigKey,
  readMachineFileValue,
  removeRetiredMachineConfigKeys,
  setMachineValue,
} from '../../../shared/machine-config.ts'
import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'

type Presentation = { log(message: string): void }

const registryEnvironmentKeys = new Map<string, MachineConfigKey>()
for (const [key, entry] of Object.entries(MACHINE_CONFIG)) {
  if ('environment' in entry && entry.environment) {
    registryEnvironmentKeys.set(entry.environment, key as MachineConfigKey)
  }
  if ('legacyEnvironment' in entry && entry.legacyEnvironment) {
    registryEnvironmentKeys.set(entry.legacyEnvironment, key as MachineConfigKey)
  }
}

function parsedAssignment(line: string): { name: string; value: string } | null {
  if (!line.trim() || line.trimStart().startsWith('#')) return null
  try {
    const entries = Object.entries(parseEnv(line))
    const entry = entries.length === 1 ? entries[0] : undefined
    return entry?.[1] === undefined ? null : { name: entry[0], value: entry[1] }
  } catch {
    return null
  }
}

function migrateAssignment(input: {
  assignment: { name: string; value: string }
  environment: ConfigEnvironment
  presentation: Presentation
}): boolean {
  const key = registryEnvironmentKeys.get(input.assignment.name)
  if (!key) {
    input.presentation.log(`dropped unmapped environment variable ${input.assignment.name}`)
    return false
  }
  const stored = readMachineFileValue(key, input.environment)
  if (stored === undefined) {
    setMachineValue(key, input.assignment.value, input.environment)
    input.presentation.log(`moved ${input.assignment.name} to machine config key ${key}`)
    return false
  }
  const expected =
    MACHINE_CONFIG[key].type === 'integer' ? Number(input.assignment.value) : input.assignment.value
  if (stored === expected) {
    input.presentation.log(`dropped ${input.assignment.name}; it matches machine config key ${key}`)
    return false
  }
  input.presentation.log(
    `kept conflicting ${input.assignment.name}; machine config key ${key} differs`,
  )
  return true
}

/** Migrate and remove the retired bottega.env source plus retired machine.toml keys. */
export function migrateRetiredMachineConfiguration(
  presentation: Presentation,
  environment: ConfigEnvironment = process.env,
): void {
  for (const key of removeRetiredMachineConfigKeys(environment)) {
    presentation.log(`removed retired machine config key ${key}`)
  }

  const path = join(resolveConfigRoot(environment), `${PLATFORM_SLUG}.env`)
  if (!existsSync(path)) return
  const text = readFileSync(path, 'utf8')
  const conflicts: string[] = []
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const assignment = parsedAssignment(line)
    if (!assignment) {
      if (line.trim() && !line.trimStart().startsWith('#')) {
        presentation.log(`dropped unmapped environment-file line ${index + 1}`)
      }
      continue
    }
    if (migrateAssignment({ assignment, environment, presentation })) conflicts.push(line)
  }

  if (conflicts.length === 0) {
    unlinkSync(path)
    presentation.log(`removed retired environment file ${path}`)
    return
  }
  writeFileSync(path, `${conflicts.join('\n')}\n`, { mode: 0o600 })
  throw new RefusalError(
    refusal(
      'machine-config.env-file-conflict',
      `refusing machine update: ${path} has conflicting registry variables`,
      {
        kind: 'edit',
        text: `edit the named lines in ${path} to match machine.toml or remove them, then rerun ${PLATFORM_SLUG} machine update`,
      },
    ),
  )
}
