// concern: settings-machine-permissions
/** Owns operator-only edits to the machine permission overlay. */
import {
  editMachinePermission,
  type MachinePermissionOperation,
  type MachinePermissionOverlay,
  readMachinePermissions,
} from '../../../shared/machine-config.ts'
import { refusal } from '../../../shared/refusal.ts'
import {
  SETTINGS_PERMISSION_LISTS,
  type SettingsPermissionList,
} from '../../../shared/settings-permission-lists.ts'
import { RefusalError } from '../refusal-error.ts'
import { isOrchWorkerProcess, type ProcessInventory } from '../run/run-process.ts'

/** The refusal for a permission list name that is not allow, ask or deny. */
export function permissionListRefusal(): RefusalError {
  return new RefusalError(
    refusal(
      'settings.permission-list-invalid',
      `refusing settings permission: --list must be ${SETTINGS_PERMISSION_LISTS.join(', ')}`,
      { kind: 'edit', text: `pass --list as one of ${SETTINGS_PERMISSION_LISTS.join(', ')}` },
    ),
  )
}

/** The refusal for a permission edit that names no rule. */
export function permissionRuleRefusal(): RefusalError {
  return new RefusalError(
    refusal(
      'settings.permission-rule-required',
      'refusing settings permission: --rule is required',
      { kind: 'edit', text: 'pass --rule with the permission rule to edit' },
    ),
  )
}

export function machinePermissionListPresentation(
  overlay: MachinePermissionOverlay,
  json: boolean,
): string[] {
  if (json) return [JSON.stringify(overlay)]
  return SETTINGS_PERMISSION_LISTS.flatMap((list) => [
    ...overlay.additions[list].map((rule) => `${list}\tadditions\t${rule}`),
    ...overlay.drop[list].map((rule) => `${list}\tdrop\t${rule}`),
  ])
}

export function listMachineSettingsPermissions(
  json: boolean,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return machinePermissionListPresentation(readMachinePermissions(env), json)
}

export function editMachineSettingsPermission(
  input: {
    operation: MachinePermissionOperation
    list: string | undefined
    rule: string | undefined
  },
  env: NodeJS.ProcessEnv = process.env,
  pid = process.pid,
  inventory?: ProcessInventory,
): { changed: boolean; counts: Record<SettingsPermissionList, number>; message: string } {
  if (!SETTINGS_PERMISSION_LISTS.includes(input.list as SettingsPermissionList))
    throw permissionListRefusal()
  const rule = input.rule?.trim()
  if (!rule) throw permissionRuleRefusal()
  if (isOrchWorkerProcess(env, pid, inventory))
    throw new RefusalError(
      refusal(
        'settings.machine-permission-from-worker',
        'refusing machine permission write from an orchestrator worker run',
        { kind: 'edit', text: 'an operator must edit machine permissions outside a worker run' },
      ),
    )
  const result = editMachinePermission(
    input.operation,
    input.list as SettingsPermissionList,
    rule,
    env,
  )
  const target = input.operation === 'drop' || input.operation === 'undrop' ? 'drop' : 'additions'
  return {
    changed: result.changed,
    counts: {
      allow: result.overlay[target].allow.length,
      ask: result.overlay[target].ask.length,
      deny: result.overlay[target].deny.length,
    },
    message: result.changed ? 'updated machine permissions' : 'machine permissions already current',
  }
}
