// concern: settings-flag-refusals
/** Knows the refusals for settings command flags shared by command modules and the import command line their remedies cite; it must not know stores, rows or rendering. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal } from '../../../shared/refusal.ts'
import { SETTINGS_PERMISSION_LISTS } from '../../../shared/settings-permission-lists.ts'
import { RefusalError } from '../refusal-error.ts'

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

/** The refusal for a settings command that names neither --user nor --project; both flags is settingsTargetBothRefusal. */
export function settingsTargetRequiredRefusal(): RefusalError {
  return new RefusalError(
    refusal('settings.target-required', 'refusing settings: pass --user or --project <name>', {
      kind: 'edit',
      text: 'pass --user, or pass --project with a project name',
    }),
  )
}

/** The refusal for a settings command that names both --user and --project. */
export function settingsTargetBothRefusal(): RefusalError {
  return new RefusalError(
    refusal('settings.target-both', 'refusing settings: pass --user or --project, not both', {
      kind: 'edit',
      text: 'pass only one of --user or --project <name>',
    }),
  )
}

/** The refusal for a project whose register row has not turned managedContext on. */
export function managedContextOffRefusal(name: string): RefusalError {
  return new RefusalError(
    refusal(
      'settings.project-managed-context-off',
      `refusing settings: project ${name} does not have managedContext on`,
      { kind: 'edit', text: 'set managedContext true on the project register row' },
    ),
  )
}

/** The `machine settings import` invocation, with the target flag, that creates a missing settings row. */
export function rowImportCommand(
  target: { kind: 'user' } | { kind: 'project'; name: string },
): string {
  const flag = target.kind === 'user' ? '--user' : `--project ${target.name}`
  return `${PLATFORM_SLUG} machine settings import ${flag}`
}
