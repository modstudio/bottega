// concern: refusal-override test infrastructure
/** Installs a request already resolved against the default rule set, so a test needs no stored-rules read. Knows the ambient install; must not know any refusal site. */
import type { SettingsPermissionList } from '../../shared/settings-permission-lists.ts'
import type { FeedbackNotePort } from '../src/refusal-override/refusal-override-feedback.ts'
import { installOverrideRequest } from '../src/refusal-override/refusal-override-pass.ts'
import { resolveOverrideActors } from '../src/refusal-override/refusal-override-policy.ts'
import type { OverrideRequest } from '../src/refusal-override/refusal-override-request.ts'

/** Installs `request` with the actors the default rule set gives its code and readable rules; `actors` and `rulesReadable` override that for a test of another rule. */
export function installResolvedOverrideRequest(
  request: OverrideRequest | null,
  options: {
    notes?: FeedbackNotePort
    actors?: SettingsPermissionList
    rulesReadable?: boolean
  } = {},
): void {
  if (!request) {
    installOverrideRequest(null)
    return
  }
  installOverrideRequest(
    request,
    {
      actors:
        options.actors ?? resolveOverrideActors(request.code, { allow: [], ask: [], deny: [] }),
      rulesReadable: options.rulesReadable ?? true,
    },
    options.notes,
  )
}
