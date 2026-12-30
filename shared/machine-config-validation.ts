import { z } from 'zod'
import { PLATFORM_SLUG } from './brand.ts'
import { refusal, renderRefusal } from './refusal.ts'
import { containsSecretShaped } from './secret-shaped.ts'
import {
  SETTINGS_PERMISSION_LISTS,
  type SettingsPermissionList,
} from './settings-permission-lists.ts'

export type MachineConfigEntry = {
  environment?: string
  type: 'string' | 'integer'
  default: string | number
  values?: readonly string[]
  validator?: (value: string | number) => string | null
}

export const warnedMachineConfigMessages = new Set<string>()

export const RETIRED_MACHINE_CONFIG_KEYS = [
  'refusal.bypass-default',
  'machine.browser_host',
  'machine.wake.ssh_hosts',
] as const

export function writeWarning(message: string): void {
  process.stderr.write(`${message}\n`)
}

function warnUnknownMachineKey(
  path: string,
  key: string,
  warn: (message: string) => void,
  warned: Set<string>,
): void {
  const warningKey = `unknown:${path}:${key}`
  if (warned.has(warningKey)) return
  warned.add(warningKey)
  warn(
    `machine config ${path}: ignoring unknown key ${key}; a newer ${PLATFORM_SLUG} may have written it`,
  )
}

function warnRetiredMachineKey(
  path: string,
  key: string,
  warn: (message: string) => void,
  warned: Set<string>,
): void {
  const warningKey = `retired:${path}:${key}`
  if (warned.has(warningKey)) return
  warned.add(warningKey)
  warn(`machine config ${path}: ignoring retired key ${key}; the next write will remove it`)
}

const permissionRuleSchema = z
  .string()
  .refine((rule) => !containsSecretShaped(rule), 'secret-shaped permission rule')
const permissionListsSchema = z
  .object(
    Object.fromEntries(
      SETTINGS_PERMISSION_LISTS.map((list) => [list, z.array(permissionRuleSchema).optional()]),
    ) as Record<SettingsPermissionList, z.ZodOptional<z.ZodArray<typeof permissionRuleSchema>>>,
  )
  .strict()
const permissionsSchema = permissionListsSchema
  .extend({ drop: permissionListsSchema.optional() })
  .strict()

export function valueSchema(entry: MachineConfigEntry, environmentValue: boolean) {
  if (entry.type === 'string') return z.string()
  return environmentValue
    ? z
        .string()
        .regex(/^-?\d+$/)
        .transform(Number)
        .pipe(z.number().int())
    : z.number().int()
}

function validatedChildTable(
  table: Record<string, MachineConfigEntry>,
  known: string[],
  child: unknown,
  key: string,
  path: string,
  warn: (message: string) => void,
  warned: Set<string>,
): Record<string, unknown> | null {
  const entry = table[key]
  if (entry) {
    const result = valueSchema(entry, false).safeParse(child)
    if (!result.success) {
      const expected = entry.type === 'integer' ? 'an integer' : 'a string'
      throw new Error(
        renderRefusal(
          refusal(
            'machine-config.file-key-wrong-type',
            `refusing machine config ${path}: key ${key} must be ${expected}`,
            { kind: 'edit', text: `edit ${path} so ${key} is ${expected}` },
          ),
        ),
      )
    }
    return null
  }
  if ((RETIRED_MACHINE_CONFIG_KEYS as readonly string[]).includes(key)) {
    warnRetiredMachineKey(path, key, warn, warned)
    return null
  }
  if (!known.some((candidate) => candidate.startsWith(`${key}.`))) {
    warnUnknownMachineKey(path, key, warn, warned)
    return null
  }
  if (typeof child !== 'object' || child === null || Array.isArray(child)) {
    throw new Error(
      renderRefusal(
        refusal(
          'machine-config.key-not-table',
          `refusing machine config ${path}: key ${key} must be a table`,
          { kind: 'edit', text: `edit ${path} so ${key} is a TOML table` },
        ),
      ),
    )
  }
  return child as Record<string, unknown>
}

function validateAutonomyTable(
  name: string,
  child: unknown,
  prefix: string,
  path: string,
): boolean {
  if (prefix || name !== 'autonomy') return false
  if (typeof child !== 'object' || child === null || Array.isArray(child))
    throw new Error(
      renderRefusal(
        refusal(
          'machine-config.autonomy-not-table',
          `refusing machine config ${path}: key autonomy must be a table`,
          { kind: 'edit', text: `edit ${path} so autonomy is a TOML table` },
        ),
      ),
    )
  return true
}

function validatePermissionsTable(
  name: string,
  child: unknown,
  prefix: string,
  path: string,
): boolean {
  if (prefix || name !== 'permissions') return false
  const result = permissionsSchema.safeParse(child)
  if (result.success) return true
  const secretIssue = result.error.issues.find(
    (issue) => issue.message === 'secret-shaped permission rule',
  )
  if (secretIssue) {
    const location = secretIssue.path.reduce<string>(
      (current, part) =>
        typeof part === 'number' ? `${current}[${part}]` : `${current}.${String(part)}`,
      'permissions',
    )
    throw new Error(
      renderRefusal(
        refusal(
          'machine-config.permission-rule-secret-shaped',
          `refusing machine config ${path}: secret-shaped permission rule at ${location}`,
          {
            kind: 'edit',
            text: `remove the secret-shaped permission rule at ${location} from ${path}; permission rules hold no secrets`,
          },
        ),
      ),
    )
  }
  if (!result.success)
    throw new Error(
      renderRefusal(
        refusal(
          'machine-config.permissions-shape-invalid',
          `refusing machine config ${path}: permissions must contain only optional allow, ask, deny string lists and a drop table with the same lists`,
          {
            kind: 'edit',
            text: `edit ${path} so permissions holds only allow, ask and deny string lists and a drop table with the same lists`,
          },
        ),
      ),
    )
  return true
}

function validateProjectTable(
  child: unknown,
  prefix: string,
  key: string,
  path: string,
  warn: (message: string) => void,
  warned: Set<string>,
): boolean {
  if (prefix !== 'projects' || key === 'projects.clone_root') return false
  if (typeof child !== 'object' || child === null || Array.isArray(child))
    throw new Error(
      renderRefusal(
        refusal(
          'machine-config.project-key-not-table',
          `refusing machine config ${path}: key ${key} must be a table`,
          { kind: 'edit', text: `edit ${path} so ${key} is a TOML table` },
        ),
      ),
    )
  const project = child as Record<string, unknown>
  for (const projectKey of Object.keys(project)) {
    if (projectKey !== 'autonomy') warnUnknownMachineKey(path, `${key}.${projectKey}`, warn, warned)
  }
  if (
    project.autonomy !== undefined &&
    (typeof project.autonomy !== 'object' ||
      project.autonomy === null ||
      Array.isArray(project.autonomy))
  )
    throw new Error(
      renderRefusal(
        refusal(
          'machine-config.project-autonomy-not-table',
          `refusing machine config ${path}: key ${key}.autonomy must be a table`,
          { kind: 'edit', text: `edit ${path} so ${key}.autonomy is a TOML table` },
        ),
      ),
    )
  return true
}

export function validateFile(
  table: Record<string, MachineConfigEntry>,
  parsed: unknown,
  path: string,
  warn: (message: string) => void = writeWarning,
  warned: Set<string> = warnedMachineConfigMessages,
): void {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      renderRefusal(
        refusal(
          'machine-config.not-a-table',
          `refusing machine config ${path}: expected a TOML table`,
          {
            kind: 'edit',
            text: `edit ${path} so its top level is a TOML table of keys and tables`,
          },
        ),
      ),
    )
  }
  const known = [...Object.keys(table), ...RETIRED_MACHINE_CONFIG_KEYS]
  const visit = (value: Record<string, unknown>, prefix = ''): void => {
    for (const [name, child] of Object.entries(value)) {
      const key = prefix ? `${prefix}.${name}` : name
      if (
        validateAutonomyTable(name, child, prefix, path) ||
        validatePermissionsTable(name, child, prefix, path) ||
        validateProjectTable(child, prefix, key, path, warn, warned)
      )
        continue
      const childTable = validatedChildTable(table, known, child, key, path, warn, warned)
      if (childTable) visit(childTable, key)
    }
  }
  visit(parsed as Record<string, unknown>)
}

/** The refusal text for a machine value whose environment variable has the wrong type. */
export function environmentValueWrongTypeMessage(
  key: string,
  environmentSource: string,
  expected: string,
): string {
  return renderRefusal(
    refusal(
      'machine-config.environment-value-wrong-type',
      `refusing machine config key ${key}: ${environmentSource} must be ${expected}`,
      { kind: 'edit', text: `set ${environmentSource} to ${expected} or unset it` },
    ),
  )
}

/** The refusal text for an autonomy value outside the accepted list. */
export function autonomyValueInvalidMessage(key: string, accepted: readonly string[]): string {
  return renderRefusal(
    refusal(
      'machine-config.autonomy-value-invalid',
      `refusing autonomy config key ${key}: value must be one of ${accepted.join(', ')}`,
      { kind: 'edit', text: `pass one of ${accepted.join(', ')} as the value for ${key}` },
    ),
  )
}

/** The refusal text for a machine value its validator rejected; `validation` is the validator's reason. */
export function machineValueInvalidMessage(key: string, validation: string): string {
  return renderRefusal(
    refusal('machine-config.value-invalid', `refusing machine config key ${key}: ${validation}`, {
      kind: 'edit',
      text: `write a valid value with ${PLATFORM_SLUG} config set --machine ${key} ${key === 'machine.id' ? '<uuid>' : '<value>'}`,
    }),
  )
}

/** The refusal text for a stored machine.id that is not a UUID. */
export function machineIdNotUuidMessage(): string {
  return renderRefusal(
    refusal(
      'machine-config.machine-id-not-uuid',
      'refusing machine config: machine.id must be a UUID',
      {
        kind: 'edit',
        text: `write a valid value with ${PLATFORM_SLUG} config set --machine machine.id <uuid>`,
      },
    ),
  )
}
