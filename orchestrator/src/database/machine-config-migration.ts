// concern: retired machine configuration migration
/** Moves the former env-file settings into machine.toml without exposing their values. */

import { existsSync, readFileSync, unlinkSync } from 'node:fs'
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
import {
  decideMachineConfigMigration,
  type MigrationEnvLine,
  type MigrationMappedValue,
} from './machine-config-migration-decision.ts'

type Presentation = { log(message: string): void }

const RETIRED_ENVIRONMENT_KEYS: Readonly<Record<string, MachineConfigKey>> = {
  BOTTEGA_LOCAL_BASE_URL: 'model_host.url',
  BOTTEGA_LOCAL_MODEL: 'model_host.model',
  BOTTEGA_LOCAL_WOL_MAC: 'model_host.wol_mac',
}

function removeRetiredKeysAndReport(
  presentation: Presentation,
  environment: ConfigEnvironment,
): void {
  for (const key of removeRetiredMachineConfigKeys(environment)) {
    presentation.log(`removed retired machine config key ${key}`)
  }
}

const registryEnvironmentKeys = new Map<string, MachineConfigKey>()
for (const [name, key] of Object.entries(RETIRED_ENVIRONMENT_KEYS)) {
  registryEnvironmentKeys.set(name, key)
}
for (const [key, entry] of Object.entries(MACHINE_CONFIG)) {
  if ('environment' in entry && entry.environment) {
    registryEnvironmentKeys.set(entry.environment, key as MachineConfigKey)
  }
}

function parsedAssignment(line: string, lineNumber: number): MigrationEnvLine | null {
  if (!line.trim() || line.trimStart().startsWith('#')) return null
  try {
    const entries = Object.entries(parseEnv(line))
    const entry = entries.length === 1 ? entries[0] : undefined
    return entry?.[1] === undefined
      ? { line: lineNumber, unparseable: true }
      : { line: lineNumber, name: entry[0], value: entry[1] }
  } catch {
    return { line: lineNumber, unparseable: true }
  }
}

function mappedValues(
  lines: readonly MigrationEnvLine[],
  environment: ConfigEnvironment,
): MigrationMappedValue[] {
  const variables = new Set(lines.flatMap((line) => ('name' in line ? [line.name] : [])))
  return [...variables].flatMap((variable) => {
    const key = registryEnvironmentKeys.get(variable)
    return key
      ? [
          {
            variable,
            key,
            type: MACHINE_CONFIG[key].type,
            stored: readMachineFileValue(key, environment),
          },
        ]
      : []
  })
}

/** Migrate and remove the retired bottega.env source plus retired machine.toml keys. */
export function migrateRetiredMachineConfiguration(
  presentation: Presentation,
  environment: ConfigEnvironment = process.env,
): void {
  const path = join(resolveConfigRoot(environment), `${PLATFORM_SLUG}.env`)
  if (!existsSync(path)) {
    removeRetiredKeysAndReport(presentation, environment)
    return
  }
  const text = readFileSync(path, 'utf8')
  const lines = text
    .split(/\r?\n/)
    .flatMap((line, index) => parsedAssignment(line, index + 1) ?? [])
  const decision = decideMachineConfigMigration(lines, mappedValues(lines, environment))

  if (decision.conflicts.length) {
    for (const conflict of decision.conflicts) {
      presentation.log(
        `kept conflicting ${conflict.variable} on line ${conflict.line}; machine config key ${conflict.key} differs`,
      )
    }
    const conflicts = decision.conflicts
      .map((conflict) => `line ${conflict.line} ${conflict.variable}`)
      .join(', ')
    throw new RefusalError(
      refusal(
        'machine-config.env-file-conflict',
        `refusing machine update: ${path} has conflicting registry variables: ${conflicts}`,
        {
          kind: 'edit',
          text: `edit the named lines in ${path} to match machine.toml or remove them, then rerun ${PLATFORM_SLUG} machine update`,
        },
      ),
    )
  }

  removeRetiredKeysAndReport(presentation, environment)
  for (const move of decision.moves) {
    setMachineValue(move.key, move.value, environment)
    presentation.log(`moved ${move.variable} to machine config key ${move.key}`)
  }
  for (const drop of decision.drops) {
    if (drop.kind === 'matching') {
      presentation.log(`dropped ${drop.name}; it matches machine config`)
    } else if (drop.kind === 'unmapped') {
      presentation.log(`dropped unmapped environment variable ${drop.name}`)
    } else {
      presentation.log(`dropped unparseable environment-file line ${drop.line}`)
    }
  }
  unlinkSync(path)
  presentation.log(`removed retired environment file ${path}`)
}
