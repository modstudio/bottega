// concern: settings
/** Owned Claude settings policy over the shared stored shape. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal } from '../../../shared/refusal.ts'
import { containsSecretShaped } from '../../../shared/secret-shaped.ts'
import {
  SETTINGS_PERMISSION_LISTS,
  type SettingsPermissionList,
} from '../../../shared/settings-permission-lists.ts'
import {
  AUTO_MODE_LISTS,
  type AutoModeList,
  ENV_NAME,
  OWNED_AUTO_MODE_SCHEMA,
  OWNED_SETTINGS_OPTIONS_ACCEPTED,
  OWNED_SETTINGS_SCHEMA,
  type OwnedAutoMode,
  type OwnedSettings,
  parseStoredSettingsRow,
  STORED_SETTINGS_REMEDY,
  StoredSettingsRowError,
} from '../../../shared/stored-settings.ts'
import { RefusalError } from '../refusal-error.ts'

export { containsSecretShaped } from '../../../shared/secret-shaped.ts'

const STORED_SETTINGS_REMEDY_TEXT = STORED_SETTINGS_REMEDY.replace(/^cleared by: /, '')

export const SETTINGS_SLUG = 'settings'
export const SETTINGS_SCOPE = 'settings'
export const PERMISSION_LISTS = SETTINGS_PERMISSION_LISTS
export type PermissionList = SettingsPermissionList
export type { AutoModeList, OwnedAutoMode, OwnedSettings }
export { AUTO_MODE_LISTS, ENV_NAME }

export type SubagentHooksChoice = NonNullable<OwnedSettings['options']>['subagentHooks']

export function subagentBlockingOn(options: OwnedSettings['options']): boolean {
  return options?.subagentHooks === 'on'
}

export function subagentHooksOptions(choice: SubagentHooksChoice): OwnedSettings['options'] {
  return choice ? { subagentHooks: choice } : undefined
}

export function subagentBlockingState(options: OwnedSettings['options']): {
  blocking: 'on' | 'off'
  source: 'user' | 'default'
} {
  return subagentBlockingOn(options)
    ? { blocking: 'on', source: 'user' }
    : { blocking: 'off', source: 'default' }
}

export type SettingsEnvOperation = 'set' | 'unset'

export type SettingsEnvEdit = {
  settings: OwnedSettings
  changed: boolean
  message: string
}

export const SETTINGS_PARSE_REFUSAL =
  'refusing settings file: cannot parse JSON\ncleared by: fix the JSON syntax in the settings file'

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function extractOwnedSettings(value: unknown): OwnedSettings {
  if (!isPlainObject(value)) {
    throw new Error(SETTINGS_PARSE_REFUSAL)
  }
  const autoMode = Object.hasOwn(value, 'autoMode') ? parseAutoMode(value.autoMode) : undefined
  return {
    permissions: Object.hasOwn(value, 'permissions') ? value.permissions : {},
    hooks: Object.hasOwn(value, 'hooks') ? value.hooks : {},
    ...(autoMode === undefined ? {} : { autoMode }),
    envKeys: [],
  }
}

export function serializeOwnedSettings(owned: OwnedSettings): string {
  return `${JSON.stringify(
    {
      permissions: owned.permissions,
      hooks: owned.hooks,
      ...(owned.autoMode === undefined ? {} : { autoMode: owned.autoMode }),
      ...(owned.options === undefined ? {} : { options: owned.options }),
      env: owned.env ?? {},
      envKeys: owned.envKeys ?? [],
    },
    null,
    2,
  )}\n`
}

export function validateOwnedSettingsBody(body: string): OwnedSettings {
  let parsed: unknown
  try {
    parsed = JSON.parse(body) as unknown
  } catch {
    throw new RefusalError(
      refusal('settings.body-json-invalid', 'refusing settings body: cannot parse JSON', {
        kind: 'edit',
        text: STORED_SETTINGS_REMEDY_TEXT,
      }),
    )
  }
  const result = OWNED_SETTINGS_SCHEMA.safeParse(parsed)
  if (!result.success) {
    if (result.error.issues.some((issue) => issue.path[0] === 'options')) {
      throw new RefusalError(
        refusal('settings.body-options-invalid', 'refusing settings body: invalid options', {
          kind: 'edit',
          text: OWNED_SETTINGS_OPTIONS_ACCEPTED,
        }),
      )
    }
    throw new RefusalError(
      refusal(
        'settings.body-keys-invalid',
        'refusing settings body: unknown or missing top-level keys',
        { kind: 'edit', text: STORED_SETTINGS_REMEDY_TEXT },
      ),
    )
  }
  assertValidEnvironment(result.data, 'settings body')
  return result.data
}

export function parseStoredOwnedSettings(body: string): OwnedSettings {
  try {
    const parsed = parseStoredSettingsRow(body)
    assertValidEnvironment(parsed, 'stored settings row')
    return parsed
  } catch (error) {
    if (error instanceof StoredSettingsRowError && error.reason === 'json') {
      throw new RefusalError(
        refusal('settings.row-json-invalid', 'refusing stored settings row: cannot parse JSON', {
          kind: 'edit',
          text: STORED_SETTINGS_REMEDY_TEXT,
        }),
      )
    }
    if (error instanceof StoredSettingsRowError && error.reason === 'shape') {
      throw new RefusalError(
        refusal(
          'settings.row-shape-invalid',
          `refusing stored settings row: invalid owned settings shape at ${error.path ?? '(root)'}`,
          {
            kind: 'edit',
            text: /cleared by: ([^\n]*)$/.exec(error.message)?.[1] ?? STORED_SETTINGS_REMEDY_TEXT,
          },
        ),
      )
    }
    throw error
  }
}

export function unknownStoredSettingsKeyPath(body: string): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(body) as unknown
  } catch {
    return null
  }
  const result = OWNED_SETTINGS_SCHEMA.safeParse(parsed)
  if (result.success) return null
  const issue = result.error.issues.find((candidate) => candidate.code === 'unrecognized_keys')
  if (!issue || issue.code !== 'unrecognized_keys') return null
  return [...issue.path.map(String), issue.keys[0] ?? '(root)'].join('.')
}

export function refuseSettingsBody(scope: string, body: string): string | null {
  if (scope !== SETTINGS_SCOPE) return null
  let owned: OwnedSettings
  try {
    owned = validateOwnedSettingsBody(body)
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  return secretShapedSettingsRefusal(owned)
}

export function permissionLists(permissions: unknown): Record<PermissionList, string[]> {
  const lists: Record<PermissionList, string[]> = { allow: [], ask: [], deny: [] }
  if (!isPlainObject(permissions)) return lists
  for (const name of PERMISSION_LISTS) {
    const value = permissions[name]
    if (!Array.isArray(value)) continue
    lists[name] = value.filter((entry): entry is string => typeof entry === 'string')
  }
  return lists
}

export function allPermissionRules(permissions: unknown): string[] {
  const lists = permissionLists(permissions)
  return PERMISSION_LISTS.flatMap((name) => lists[name])
}

export function autoModeLists(autoMode?: OwnedAutoMode): Record<AutoModeList, string[]> {
  return Object.fromEntries(
    AUTO_MODE_LISTS.map((name) => [name, autoMode?.[name] ?? []]),
  ) as Record<AutoModeList, string[]>
}

export function ownedSettingsEqual(left: OwnedSettings, right: OwnedSettings): boolean {
  return (
    deepEqual(left.permissions, right.permissions) &&
    deepEqual(left.hooks, right.hooks) &&
    ((left.autoMode === undefined && right.autoMode === undefined) ||
      (left.autoMode !== undefined &&
        right.autoMode !== undefined &&
        deepEqual(left.autoMode, right.autoMode))) &&
    deepEqual(left.env ?? {}, right.env ?? {}) &&
    deepEqual(left.envKeys ?? [], right.envKeys ?? [])
  )
}

export function ownedEnvironmentNames(owned: OwnedSettings): string[] {
  return [...new Set([...Object.keys(owned.env ?? {}), ...(owned.envKeys ?? [])])].sort()
}

function assertPlainSettingsEnvSet(input: {
  operation: SettingsEnvOperation
  name: string
  value?: string
}): void {
  if (input.operation !== 'set') return
  if (input.value === undefined) {
    throw new RefusalError(
      refusal('settings.env-value-required', 'refusing settings env set: value is required', {
        kind: 'edit',
        text: 'pass the value to set',
      }),
    )
  }
  if (!containsSecretShaped(input.value)) return
  throw new RefusalError(
    refusal(
      'settings.env-secret-shaped-value',
      `refusing settings env set: ${input.name} has a secret-shaped value`,
      {
        kind: 'command',
        argv: [PLATFORM_SLUG, 'config', 'set', '<path>'],
      },
    ),
  )
}

export function editSettingsEnv(
  owned: OwnedSettings,
  input: { operation: SettingsEnvOperation; name: string; value?: string },
): SettingsEnvEdit {
  if (!ENV_NAME.test(input.name)) {
    throw new RefusalError(
      refusal(
        'settings.env-name-invalid-operation',
        `refusing settings env ${input.operation}: invalid name ${input.name}`,
        {
          kind: 'edit',
          text: 'use a name that starts with a letter or underscore and has only letters, digits and underscores',
        },
      ),
    )
  }
  assertPlainSettingsEnvSet(input)
  const current = owned.env ?? {}
  if (input.operation === 'unset' && !Object.hasOwn(current, input.name)) {
    return {
      settings: owned,
      changed: false,
      message: (owned.envKeys ?? []).includes(input.name)
        ? `${input.name} is a secrets-file name, not a plain value`
        : `${input.name} is absent`,
    }
  }
  if (input.operation === 'set' && current[input.name] === input.value) {
    return { settings: owned, changed: false, message: `${input.name} is already current` }
  }
  const entries =
    input.operation === 'set'
      ? Object.entries({ ...current, [input.name]: input.value! })
      : Object.entries(current).filter(([name]) => name !== input.name)
  const moved = input.operation === 'set' && (owned.envKeys ?? []).includes(input.name)
  return {
    settings: {
      ...owned,
      env: Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right))),
      ...(moved ? { envKeys: owned.envKeys!.filter((name) => name !== input.name) } : {}),
    },
    changed: true,
    message: moved
      ? `moved ${input.name} from envKeys to env`
      : `${input.operation === 'set' ? 'set' : 'unset'} ${input.name}`,
  }
}

function assertValidEnvironment(owned: OwnedSettings, subject: string): void {
  const plainNames = Object.keys(owned.env ?? {})
  const duplicate = plainNames.find((name) => (owned.envKeys ?? []).includes(name))
  if (duplicate) {
    throw new RefusalError(
      refusal(
        'settings.env-key-duplicate',
        `refusing ${subject}: ${duplicate} appears in both env and envKeys`,
        {
          kind: 'edit',
          text: `run \`${PLATFORM_SLUG} machine settings env unset ${duplicate}\` to keep the secrets-file name, or remove ${duplicate} from envKeys`,
        },
      ),
    )
  }
  const secret = plainNames.find((name) => containsSecretShaped(owned.env![name]!))
  if (secret) {
    throw new RefusalError(
      refusal(
        'settings.env-secret-shaped',
        `refusing ${subject}: ${secret} has a secret-shaped value`,
        { kind: 'edit', text: 'put secrets in envKeys and the secrets file' },
      ),
    )
  }
}

function secretShapedSettingsRefusal(owned: OwnedSettings): string | null {
  const paths = secretShapedPaths(owned)
  if (paths.length === 0) return null
  return (
    `refusing settings body: secret-shaped material at ${paths.join(', ')}\n` +
    'cleared by: move the credential into an env variable supplied from the secrets file'
  )
}

export function secretShapedPaths(owned: OwnedSettings): string[] {
  return [
    ...permissionSecretPaths(owned.permissions),
    ...autoModeSecretPaths(owned.autoMode ?? {}),
    ...optionSecretPaths(owned.options ?? {}),
    ...hookSecretPaths(owned.hooks),
  ]
}

function parseAutoMode(value: unknown): OwnedAutoMode {
  const result = OWNED_AUTO_MODE_SCHEMA.safeParse(value)
  if (!result.success) {
    throw new RefusalError(
      refusal('settings.auto-mode-invalid', 'refusing settings file: invalid autoMode', {
        kind: 'edit',
        text: 'use only allow, soft_deny, hard_deny, and environment arrays of strings',
      }),
    )
  }
  return result.data
}

function autoModeSecretPaths(autoMode: OwnedAutoMode): string[] {
  const paths: string[] = []
  for (const name of AUTO_MODE_LISTS) {
    for (const [index, entry] of (autoMode[name] ?? []).entries()) {
      if (containsSecretShaped(entry)) paths.push(`autoMode.${name}[${index}]`)
    }
  }
  return paths
}

function optionSecretPaths(options: Record<string, unknown>): string[] {
  return Object.entries(options).flatMap(([key, value]) =>
    typeof value === 'string' && containsSecretShaped(value) ? [`options.${key}`] : [],
  )
}

function permissionSecretPaths(permissions: unknown): string[] {
  if (!isPlainObject(permissions)) return []
  const paths: string[] = []
  for (const name of PERMISSION_LISTS) {
    const value = permissions[name]
    if (!Array.isArray(value)) continue
    for (const [index, entry] of value.entries()) {
      if (typeof entry === 'string' && containsSecretShaped(entry)) {
        paths.push(`permissions.${name}[${index}]`)
      }
    }
  }
  return paths
}

function hookSecretPaths(hooks: unknown): string[] {
  const paths: string[] = []
  walkHookText(hooks, 'hooks', paths)
  return paths
}

function walkHookText(value: unknown, path: string, paths: string[]): void {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      walkHookText(item, `${path}[${index}]`, paths)
    }
    return
  }
  if (!isPlainObject(value)) return
  for (const [key, child] of Object.entries(value)) {
    const next = `${path}.${key}`
    if ((key === 'command' || key === 'matcher') && typeof child === 'string') {
      if (containsSecretShaped(child)) paths.push(next)
      continue
    }
    walkHookText(child, next, paths)
  }
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (Array.isArray(left)) {
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => deepEqual(item, right[index]))
    )
  }
  if (!isPlainObject(left) || !isPlainObject(right)) return false
  const keys = Object.keys(left)
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && deepEqual(left[key], right[key]))
  )
}
