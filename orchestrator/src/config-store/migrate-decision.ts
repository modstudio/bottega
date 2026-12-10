// concern: config-store-migrate-decision
/** Pure legacy-row targeting and migration count decisions. */

import type { ConfigSecret } from '../../../shared/config-client.ts'
import {
  assertConfigTypeFitsPath,
  CONFIG_TYPES,
  type ConfigType,
} from '../../../shared/config-store.ts'
import { credentialIdentityPath } from '../../../shared/credential.ts'
import type { ConfigProject, ConfigSetScope, SetConfigInput } from './service.ts'

export type ConfigMigrationMapping = Record<string, { path: string; type: string }>
export type LegacyConfigRow = ConfigSecret & { destinationSpaceId: string }
export type MigrationTarget = {
  row: LegacyConfigRow
  input: Omit<SetConfigInput, 'value'>
}
export type MigrationTargetDecision = {
  targets: MigrationTarget[]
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
  mapping: ConfigMigrationMapping,
): { path: string; type: ConfigType } | string {
  const entry = mapping[key]
  if (!entry) return `legacy config ${key} has no mapping; add it to --mapping and retry`
  if (!CONFIG_TYPES.includes(entry.type as ConfigType))
    return `mapping ${key} has unknown type ${entry.type}; use one of ${CONFIG_TYPES.join(', ')}`
  try {
    assertConfigTypeFitsPath(entry.path, entry.type as ConfigType)
  } catch (error) {
    return `mapping ${key} is invalid: ${error instanceof Error ? error.message : String(error)}; edit --mapping and retry`
  }
  return { path: entry.path, type: entry.type as ConfigType }
}

function mappingRefusal(key: string, mapping: ConfigMigrationMapping): string | null {
  const target = mappedTarget(key, mapping)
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

function rowTarget(
  row: LegacyConfigRow,
  mapping: ConfigMigrationMapping,
): MigrationTarget | string {
  let target: { path: string; type: ConfigType } | string
  if (row.provider && row.type && CONFIG_TYPES.includes(row.type as ConfigType)) {
    target = {
      path: credentialIdentityPath(row.provider, row.name ?? null, row.type),
      type: row.type as ConfigType,
    }
  } else target = mappedTarget(row.key, mapping)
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

export function decideConfigMigrationTargets(
  rows: readonly LegacyConfigRow[],
  mapping: ConfigMigrationMapping,
): MigrationTargetDecision {
  const targets: MigrationTarget[] = []
  const present = new Set(rows.map((row) => row.key))
  const refusals = Object.keys(mapping)
    .filter((key) => !present.has(key))
    .flatMap((key) => {
      const refusal = mappingRefusal(key, mapping)
      return refusal ? [refusal] : []
    })
  for (const row of rows) {
    const decision = rowTarget(row, mapping)
    if (typeof decision === 'string') refusals.push(decision)
    else targets.push(decision)
  }
  const duplicates = new Map<string, MigrationTarget[]>()
  for (const target of targets) {
    const address = targetAddress(target)
    duplicates.set(address, [...(duplicates.get(address) ?? []), target])
  }
  const conflicting = new Set<MigrationTarget>()
  for (const group of duplicates.values()) {
    if (group.length < 2) continue
    for (const target of group) conflicting.add(target)
    refusals.push(
      `legacy configs ${group.map((target) => target.row.key).join(', ')} map to ${group[0]!.input.path} in one scope; give each a distinct path and retry`,
    )
  }
  return {
    targets: targets.filter((target) => !conflicting.has(target)),
    refusals,
    unusedMappings: Object.keys(mapping)
      .filter((key) => !present.has(key))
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
