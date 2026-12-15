// concern: retired machine configuration migration decision
/** Decides env-file migration from already-gathered plain values. */

import type { MachineConfigKey } from '../../../shared/machine-config.ts'

export type MigrationEnvLine =
  | { line: number; name: string; value: string }
  | { line: number; unparseable: true }

export type MigrationMappedValue = {
  variable: string
  key: MachineConfigKey
  type: 'string' | 'integer'
  stored: string | number | undefined
}

export type MachineConfigMigrationDecision = {
  moves: { key: MachineConfigKey; value: string; variable: string }[]
  drops: {
    kind: 'matching' | 'unmapped' | 'unparseable'
    line: number
    name?: string
  }[]
  conflicts: { line: number; variable: string; key: MachineConfigKey }[]
}

/** Classify every meaningful env-file line without reading or writing configuration. */
export function decideMachineConfigMigration(
  lines: readonly MigrationEnvLine[],
  mappedValues: readonly MigrationMappedValue[],
): MachineConfigMigrationDecision {
  const mappedByVariable = new Map(mappedValues.map((item) => [item.variable, item]))
  const decision: MachineConfigMigrationDecision = { moves: [], drops: [], conflicts: [] }
  const mappedLinesByKey = new Map<
    MachineConfigKey,
    { line: number; name: string; value: string; mapped: MigrationMappedValue }[]
  >()

  for (const line of lines) {
    if ('unparseable' in line) {
      decision.drops.push({ kind: 'unparseable', line: line.line })
      continue
    }
    const mapped = mappedByVariable.get(line.name)
    if (!mapped) {
      decision.drops.push({ kind: 'unmapped', line: line.line, name: line.name })
      continue
    }
    const grouped = mappedLinesByKey.get(mapped.key) ?? []
    grouped.push({ ...line, mapped })
    mappedLinesByKey.set(mapped.key, grouped)
  }

  for (const [key, grouped] of mappedLinesByKey) {
    if (new Set(grouped.map((line) => line.value)).size > 1) {
      decision.conflicts.push(
        ...grouped.map((line) => ({ line: line.line, variable: line.name, key })),
      )
      continue
    }
    const first = grouped[0]!
    if (first.mapped.stored === undefined) {
      decision.moves.push({ key, value: first.value, variable: first.name })
      continue
    }
    const value = first.mapped.type === 'integer' ? Number(first.value) : first.value
    if (first.mapped.stored === value) {
      decision.drops.push(
        ...grouped.map((line) => ({ kind: 'matching' as const, line: line.line, name: line.name })),
      )
      continue
    }
    decision.conflicts.push(
      ...grouped.map((line) => ({ line: line.line, variable: line.name, key })),
    )
  }

  return decision
}
