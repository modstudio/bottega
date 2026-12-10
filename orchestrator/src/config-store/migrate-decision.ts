// concern: config-store-migrate-decision
/** Pure legacy-row targeting and migration count decisions. */

import type { ConfigSecret } from '../../../shared/config-client.ts'
import {
  assertConfigTypeFitsPath,
  CONFIG_SECRET_TYPES,
  CONFIG_TYPES,
  type ConfigType,
  configVariable,
  configVariableCollision,
  isSecretConfigType,
} from '../../../shared/config-store.ts'
import { credentialIdentityPath } from '../../../shared/credential.ts'
import type { ConfigProject, ConfigSetScope, SetConfigInput } from './service.ts'

export type ConfigMigrationMapping = Record<string, { path: string; type: string } | { skip: true }>
type ConfigMigrationMappingEntry = ConfigMigrationMapping[string]
type ConfigMigrationTargetEntry = Exclude<ConfigMigrationMappingEntry, { skip: true }>
export type LegacyConfigRow = ConfigSecret & { destinationSpaceId: string }
export type MigrationTarget = {
  row: LegacyConfigRow
  input: Omit<SetConfigInput, 'value' | 'mode' | 'environment'> &
    ReturnType<typeof legacyConfigSelectors>
}
export type MigrationTargetDecision = {
  targets: MigrationTarget[]
  skippedRows: LegacyConfigRow[]
  refusals: string[]
  unusedMappings: string[]
}

const targetAddress = (target: MigrationTarget) =>
  [
    target.input.project.destinationSpaceId,
    target.input.scope,
    target.input.project.id ?? '',
    target.input.path,
    target.input.mode,
    target.input.environment,
  ].join('\0')

function mappedTarget(
  key: string,
  entry: ConfigMigrationTargetEntry | undefined,
): { path: string; type: ConfigType } | string {
  if (!entry)
    return `legacy config ${key} has no mapping; add a mapping entry with a sealed type to --mapping and retry`
  if (!CONFIG_TYPES.includes(entry.type as ConfigType))
    return `mapping ${key} has unknown type ${entry.type}; use a sealed type: ${CONFIG_SECRET_TYPES.join(', ')}`
  if (!isSecretConfigType(entry.type as ConfigType))
    return `mapping ${key} has plain type ${entry.type}; the legacy value is sealed, so use a sealed type`
  try {
    assertConfigTypeFitsPath(entry.path, entry.type as ConfigType)
  } catch (error) {
    return `mapping ${key} is invalid: ${error instanceof Error ? error.message : String(error)}; edit --mapping and retry`
  }
  return { path: entry.path, type: entry.type as ConfigType }
}

const isSkipMappingEntry = (
  entry: ConfigMigrationMappingEntry | undefined,
): entry is { skip: true } => Boolean(entry && 'skip' in entry)

function mappingRefusal(key: string, mapping: ConfigMigrationMapping): string | null {
  const entry = mapping[key]
  if (isSkipMappingEntry(entry)) return null
  const target = mappedTarget(key, entry)
  return typeof target === 'string' ? target : null
}

export function legacyConfigSelectors(row: LegacyConfigRow): {
  mode: 'live' | 'test' | 'default'
  environment: 'local'
} {
  return {
    mode: (row.mode ?? 'default') as 'live' | 'test' | 'default',
    environment: 'local',
  }
}

function typedRowOwnsTarget(
  row: LegacyConfigRow,
): row is LegacyConfigRow & { provider: string; type: ConfigType } {
  return Boolean(row.provider && row.type && isSecretConfigType(row.type as ConfigType))
}

function rowTarget(
  row: LegacyConfigRow,
  mappingEntry: ConfigMigrationTargetEntry | undefined,
): MigrationTarget | string {
  let target: { path: string; type: ConfigType } | string
  if (typedRowOwnsTarget(row)) {
    target = {
      path: credentialIdentityPath(row.provider, row.name ?? null, row.type),
      type: row.type,
    }
  } else target = mappedTarget(row.key, mappingEntry)
  if (typeof target === 'string') return target
  try {
    assertConfigTypeFitsPath(target.path, target.type)
  } catch (error) {
    return `legacy config ${row.key} has no convertible target: ${error instanceof Error ? error.message : String(error)}; add a valid mapping and retry`
  }
  const scope: ConfigSetScope = row.scope === 'user' ? 'personal' : 'shared'
  const project: ConfigProject = {
    id: row.projectId ?? null,
    spaceId: row.destinationSpaceId,
    destinationSpaceId: row.destinationSpaceId,
  }
  return {
    row,
    input: {
      path: target.path,
      type: target.type,
      project,
      scope,
      account: row.scope === 'user' && row.projectId == null && row.reachSpaceIds != null,
      reachSpaceIds: row.reachSpaceIds ?? null,
      ...legacyConfigSelectors(row),
    },
  }
}

function planRows(rows: readonly LegacyConfigRow[], mapping: ConfigMigrationMapping) {
  const targets: MigrationTarget[] = []
  const refusals: string[] = []
  const skippedRows: LegacyConfigRow[] = []
  const usedMappings = new Set<string>()
  const referencedMappings = new Set<string>()
  for (const row of rows) {
    let mappingEntry: ConfigMigrationTargetEntry | undefined
    if (!typedRowOwnsTarget(row)) {
      referencedMappings.add(row.key)
      const entry = mapping[row.key]
      if (isSkipMappingEntry(entry)) {
        skippedRows.push(row)
        usedMappings.add(row.key)
        continue
      }
      mappingEntry = entry
    }
    const decision = rowTarget(row, mappingEntry)
    if (typeof decision === 'string') refusals.push(decision)
    else {
      targets.push(decision)
      if (!typedRowOwnsTarget(row)) usedMappings.add(row.key)
    }
  }
  return { targets, skippedRows, refusals, usedMappings, referencedMappings }
}

function duplicateAddressConflicts(targets: readonly MigrationTarget[], refusals: string[]) {
  const groups = Map.groupBy(targets, targetAddress)
  const conflicting = new Set<MigrationTarget>()
  for (const group of groups.values()) {
    if (group.length < 2) continue
    for (const target of group) conflicting.add(target)
    refusals.push(
      `legacy configs ${group.map((target) => target.row.key).join(', ')} map to ${group[0]!.input.path} in one scope; give each a distinct path and retry`,
    )
  }
  return conflicting
}

function variableConflicts(
  targets: readonly MigrationTarget[],
  conflicting: Set<MigrationTarget>,
  refusals: string[],
) {
  const eligible = targets.filter((target) => !conflicting.has(target))
  const groups = Map.groupBy(eligible, (target) => configVariable(target.input.path))
  for (const [variable, group] of groups) {
    const reachable = group.map((target) => ({ path: target.input.path, variable }))
    if (!group.some((target) => configVariableCollision(target.input.path, reachable))) continue
    for (const target of group) conflicting.add(target)
    refusals.push(
      `legacy config paths ${group.map((target) => target.input.path).join(', ')} generate the same variable ${variable}; give each a non-colliding path and retry`,
    )
  }
}

export function decideConfigMigrationTargets(
  rows: readonly LegacyConfigRow[],
  mapping: ConfigMigrationMapping,
): MigrationTargetDecision {
  const { targets, skippedRows, refusals, usedMappings, referencedMappings } = planRows(
    rows,
    mapping,
  )
  for (const key of Object.keys(mapping).filter((key) => !referencedMappings.has(key))) {
    const refusal = mappingRefusal(key, mapping)
    if (refusal) refusals.push(refusal)
  }
  const conflicting = duplicateAddressConflicts(targets, refusals)
  variableConflicts(targets, conflicting, refusals)
  return {
    targets: targets.filter((target) => !conflicting.has(target)),
    skippedRows,
    refusals,
    unusedMappings: Object.keys(mapping)
      .filter((key) => !usedMappings.has(key))
      .sort(),
  }
}

export type MigrationScopeCount = { scope: string; expected: number; actual: number }

const scopeIdentity = (target: MigrationTarget) =>
  [target.input.project.destinationSpaceId, target.input.scope, target.input.project.id ?? ''].join(
    '/',
  )

export function compareMigrationScopeCounts(
  expected: readonly MigrationTarget[],
  verified: readonly MigrationTarget[],
): MigrationScopeCount[] {
  const counts = new Map<string, { expected: number; actual: number }>()
  for (const target of expected) {
    const scope = scopeIdentity(target)
    const count = counts.get(scope) ?? { expected: 0, actual: 0 }
    count.expected += 1
    counts.set(scope, count)
  }
  for (const target of verified) {
    const scope = scopeIdentity(target)
    const count = counts.get(scope) ?? { expected: 0, actual: 0 }
    count.actual += 1
    counts.set(scope, count)
  }
  return [...counts.entries()]
    .map(([scope, count]) => ({ scope, ...count }))
    .filter((count) => count.expected !== count.actual)
    .sort((left, right) => left.scope.localeCompare(right.scope))
}
