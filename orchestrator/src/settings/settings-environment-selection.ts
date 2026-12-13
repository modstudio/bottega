// concern: settings-environment-selection
/** Selects required per-machine settings values and reports every missing name. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'
import type { OwnedSettings } from './settings.ts'
import { renderedSettingsEnvironment } from './settings-render.ts'

export function missingSettingsEnvironmentRefusal(path: string, names: readonly string[]): string {
  return [
    `refusing settings render: per-machine env values are missing from ${path}`,
    ...names.map((name) =>
      renderRefusal(
        refusal('settings.env-value-missing', name, {
          kind: 'edit',
          text:
            `add ${name} to ${path} with mode 0600, or, if it is not a secret, run ` +
            `\`${PLATFORM_SLUG} machine settings env set ${name} <value>\``,
        }),
      ),
    ),
  ].join('\n')
}

/** The refusal for env keys that exist only in a settings file, which a write would silently lose. */
export function unprotectedEnvironmentRefusal(
  path: string,
  names: readonly string[],
  droppable: boolean,
): RefusalError {
  const imported = `run \`${PLATFORM_SLUG} machine settings env import --user\` first`
  return new RefusalError(
    refusal(
      'settings.write-env-only-in-file',
      `refusing settings write: env key(s) exist only in ${path}: ${names.join(', ')}`,
      {
        kind: 'edit',
        text: droppable
          ? `${imported}, or pass ${names.map((name) => `--drop-env ${name}`).join(' ')} to drop deliberately`
          : imported,
      },
    ),
  )
}

export function environmentForSettingsApply(
  owned: OwnedSettings,
  selected: Record<string, string>,
  missing: readonly string[],
  fileExists: boolean,
): Record<string, string> | undefined {
  if (missing.length === 0) return renderedSettingsEnvironment(owned, selected)
  return fileExists ? undefined : { ...(owned.env ?? {}) }
}
