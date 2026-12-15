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

type Presentation = { log(message: string): void }

const registryEnvironmentKeys = new Map<string, MachineConfigKey>()
for (const [key, entry] of Object.entries(MACHINE_CONFIG)) {
  if (entry.environment) registryEnvironmentKeys.set(entry.environment, key as MachineConfigKey)
  if ('legacyEnvironment' in entry && entry.legacyEnvironment) {
    registryEnvironmentKeys.set(entry.legacyEnvironment, key as MachineConfigKey)
  }
}

function parsedAssignment(line: string): { name: string; value: string } | null {
  if (!line.trim() || line.trimStart().startsWith('#')) return null
  try {
    const entries = Object.entries(parseEnv(line))
    return entries.length === 1 ? { name: entries[0]![0], value: entries[0]![1] } : null
  } catch {
    return null
  }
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
    const key = registryEnvironmentKeys.get(assignment.name)
    if (!key) {
      presentation.log(`dropped unmapped environment variable ${assignment.name}`)
      continue
    }
    const stored = readMachineFileValue(key, environment)
    if (stored === undefined) {
      setMachineValue(key, assignment.value, environment)
      presentation.log(`moved ${assignment.name} to machine config key ${key}`)
      continue
    }
    const expected = MACHINE_CONFIG[key].type === 'integer' ? Number(assignment.value) : assignment.value
    if (stored === expected) {
      presentation.log(`dropped ${assignment.name}; it matches machine config key ${key}`)
      continue
    }
    conflicts.push(line)
    presentation.log(`kept conflicting ${assignment.name}; machine config key ${key} differs`)
  }

  if (conflicts.length === 0) {
    unlinkSync(path)
    presentation.log(`removed retired environment file ${path}`)
    return
  }
  writeFileSync(path, `${conflicts.join('\n')}\n`, { mode: 0o600 })
  throw new Error(
    `refusing machine update: ${path} has conflicting registry variables; edit the named lines to match machine.toml or remove them, then rerun ${PLATFORM_SLUG} machine update`,
  )
}
