// concern: config-store-core
/** Pure path, type, naming, validation, and resolution decisions for the one config store. */

import { CREDENTIAL_SLUG_SOURCE } from './credential.ts'

export const CONFIG_SECRET_TYPES = [
  'api-key',
  'access-key',
  'client-secret',
  'private-key',
  'webhook-secret',
  'token',
  'password',
  'connection-url',
  'encryption-key',
] as const
export const CONFIG_PLAIN_TYPES = [
  'url',
  'username',
  'email',
  'text',
  'integer',
  'boolean',
] as const
export const CONFIG_TYPES = [...CONFIG_SECRET_TYPES, ...CONFIG_PLAIN_TYPES] as const

export type ConfigType = (typeof CONFIG_TYPES)[number]
export type ResolutionScope =
  | 'personal-project'
  | 'personal-space'
  | 'personal-account'
  | 'shared-project'
  | 'shared-space'

export const CONFIG_SEGMENT_SOURCE = CREDENTIAL_SLUG_SOURCE
export const CONFIG_PATH_SQL_PATTERN = `^${CONFIG_SEGMENT_SOURCE.slice(1, -1)}/${CONFIG_SEGMENT_SOURCE.slice(1, -1)}(?:/${CONFIG_SEGMENT_SOURCE.slice(1, -1)})?$`
export const CONFIG_VARIABLE_SQL_PATTERN = '^[A-Z0-9_]+$'

const SEGMENT = new RegExp(CONFIG_SEGMENT_SOURCE)

export function parseConfigPath(value: string): readonly string[] {
  const segments = value.split('/')
  if (
    (segments.length !== 2 && segments.length !== 3) ||
    segments.some((part) => !SEGMENT.test(part))
  )
    throw new Error('config path must have two or three lower-case slug segments')
  return segments
}

export function assertConfigTypeFitsPath(path: string, type: ConfigType): void {
  const pathType = parseConfigPath(path).at(-1)
  if (pathType !== type)
    throw new Error(
      `type ${type} does not fit config path ${path}; its type segment is ${pathType}`,
    )
}

export function configValueKeyName(address: { path: string; mode: string; environment: string }) {
  return `${address.path}#${address.mode}@${address.environment}`
}

export function configValueEnvelopeContext(
  address: { path: string; mode: string; environment: string; scope: 'user' | 'space' },
  context: { spaceId: string; userId: string; dekId: string; rowVersion: number },
) {
  return {
    spaceId: context.spaceId,
    userId: address.scope === 'user' ? context.userId : null,
    keyName: configValueKeyName(address),
    environment: address.environment,
    dekId: context.dekId,
    rowVersion: context.rowVersion,
  }
}

export const DATA_KEY_ABSENT_OR_RETIRED = 'data key is absent or retired'

export function isDataKeyAbsentOrRetired(error: {
  status?: number
  error?: string
  message: string
}): boolean {
  const refusal = 'error' in error ? error.error : error.message
  return error.status === 422 && (refusal?.includes(DATA_KEY_ABSENT_OR_RETIRED) ?? false)
}

export function configVariable(path: string): string {
  return parseConfigPath(path)
    .map((segment) => segment.replaceAll('-', '_').toUpperCase())
    .join('_')
}

export const RESERVED_CONFIG_VARIABLES = new Set([
  'PATH',
  'HOME',
  'SHELL',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'IFS',
  'ENV',
  'BASH_ENV',
  'PROMPT_COMMAND',
  'NODE_OPTIONS',
  'NODE_PATH',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONSTARTUP',
  'PERL5OPT',
  'PERL5LIB',
  'RUBYOPT',
  'RUBYLIB',
])

const RESERVED_CONFIG_VARIABLE_PREFIXES = ['LD_', 'DYLD_', 'GIT_', 'SSH_'] as const

export function isReservedConfigVariable(variable: string): boolean {
  return (
    RESERVED_CONFIG_VARIABLES.has(variable) ||
    RESERVED_CONFIG_VARIABLE_PREFIXES.some((prefix) => variable.startsWith(prefix))
  )
}

export function configVariableCollision(
  path: string,
  reachable: readonly { path: string; variable: string }[],
): { path: string; variable: string } | null {
  const variable = configVariable(path)
  return reachable.find((row) => row.path !== path && row.variable === variable) ?? null
}

export function isSecretConfigType(type: ConfigType): boolean {
  return (CONFIG_SECRET_TYPES as readonly string[]).includes(type)
}

export function validateConfigValue(type: ConfigType, value: string): boolean {
  if (isSecretConfigType(type) || type === 'text') return value.length > 0
  if (type === 'url') {
    try {
      const parsed = new URL(value)
      return parsed.protocol.length > 1 && parsed.hostname.length > 0
    } catch {
      return false
    }
  }
  if (type === 'integer') return /^-?(?:0|[1-9]\d*)$/.test(value)
  if (type === 'boolean') return value === 'true' || value === 'false'
  if (type === 'email') return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
  return /^[^\s]+$/.test(value)
}

export type ConfigCandidate = { resolutionScope: ResolutionScope }

export type ConfigResolutionRow = {
  scope: 'user' | 'space'
  projectId: string | null
  reachSpaceIds?: readonly string[] | null
}

export type ConfigResolutionProject = { id: string | null; spaceId: string }

export function configResolutionScope(
  row: ConfigResolutionRow,
  project: ConfigResolutionProject,
  fromPersonalSpace: boolean,
): ResolutionScope | null {
  if (row.scope === 'space') {
    if (row.projectId === null) return fromPersonalSpace ? null : 'shared-space'
    return row.projectId === project.id ? 'shared-project' : null
  }
  if (row.projectId !== null) return row.projectId === project.id ? 'personal-project' : null
  if (
    fromPersonalSpace &&
    (row.reachSpaceIds === null || row.reachSpaceIds?.includes(project.spaceId))
  )
    return 'personal-account'
  return fromPersonalSpace ? null : 'personal-space'
}

export function configResolutionOrder(projectId: string | null): readonly ResolutionScope[] {
  return projectId === null
    ? ['personal-space', 'personal-account', 'shared-space']
    : ['personal-project', 'personal-space', 'personal-account', 'shared-project', 'shared-space']
}

export function resolveConfigCandidate<T extends ConfigCandidate>(
  candidates: readonly T[],
  projectId: string | null,
): T | null {
  for (const scope of configResolutionOrder(projectId)) {
    const match = candidates.find((candidate) => candidate.resolutionScope === scope)
    if (match) return match
  }
  return null
}
