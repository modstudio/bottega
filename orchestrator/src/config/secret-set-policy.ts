// concern: sealed-secret-set-policy
/** Owns blank-value refusal and repair text for sealed secret writes. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { ConfigScope } from '../../../shared/config-client.ts'
import { renderRefusal, uncodedRefusal } from '../../../shared/refusal.ts'

function secretScopeFlag(scope: ConfigScope, spaceSlug?: string): string {
  return scope === 'space' ? ` --space ${spaceSlug ?? '<slug>'}` : ''
}

export function secretSetRemedy(key: string, scope: ConfigScope, spaceSlug?: string): string {
  void key
  return `${PLATFORM_SLUG} config set <path>${secretScopeFlag(scope, spaceSlug)}`
}

export function secretDeleteRemedy(key: string, scope: ConfigScope, spaceSlug?: string): string {
  void key
  return `${PLATFORM_SLUG} config delete <path>${secretScopeFlag(scope, spaceSlug)}`
}

export function sealedEmptyRefusal(key: string, scope: ConfigScope, spaceSlug?: string): string {
  return renderRefusal(
    uncodedRefusal(
      `refusing to seal ${key}: the value piped on stdin is empty, so no value was sealed`,
      {
        kind: 'edit',
        text: `pipe the value on stdin to \`${secretSetRemedy(key, scope, spaceSlug)}\`, or remove the sealed value with \`${secretDeleteRemedy(key, scope, spaceSlug)}\``,
      },
    ),
  )
}
