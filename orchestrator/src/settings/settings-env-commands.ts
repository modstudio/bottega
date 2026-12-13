// concern: settings-env-commands
/** Owns edits to plain canonical user settings environment values. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal } from '../../../shared/refusal.ts'
import { readDoc } from '../doc/doc-authoritative-read.ts'
import { setDoc, signedInDocOwner } from '../doc/docs.ts'
import { RefusalError } from '../refusal-error.ts'
import {
  editSettingsEnv,
  parseStoredOwnedSettings,
  SETTINGS_SCOPE,
  SETTINGS_SLUG,
  type SettingsEnvOperation,
  serializeOwnedSettings,
} from './settings.ts'
import { assertNoUnknownStoredSettingsEdit } from './settings-edit-refusal.ts'

export type { SettingsEnvOperation } from './settings.ts'

export async function settingsEnvCommand(
  operation: SettingsEnvOperation,
  name: string,
  value?: string,
): Promise<{ changed: boolean; revision: string; message: string }> {
  const owner = await signedInDocOwner()
  const row = await readDoc(SETTINGS_SCOPE, null, SETTINGS_SLUG, owner)
  if (!row)
    throw new RefusalError(
      refusal(
        'settings.env-no-user-row',
        `refusing settings env ${operation}: no user settings row`,
        {
          kind: 'edit',
          text: `create the user settings row with ${PLATFORM_SLUG} machine settings import --user, then re-run the env ${operation}`,
        },
      ),
    )
  assertNoUnknownStoredSettingsEdit(row.body)
  const edit = editSettingsEnv(parseStoredOwnedSettings(row.body), { operation, name, value })
  if (!edit.changed) {
    return { changed: false, revision: row.revision!, message: edit.message }
  }
  const written = await setDoc({
    scope: SETTINGS_SCOPE,
    subject: null,
    owner,
    slug: SETTINGS_SLUG,
    title: SETTINGS_SLUG,
    body: serializeOwnedSettings(edit.settings),
    delivery: 'demand',
    reason: `${operation === 'set' ? 'set' : 'unset'} plain settings environment value`,
    expectedRevision: row.revision!,
  })
  return {
    changed: true,
    revision: written.revision!,
    message: edit.message,
  }
}
