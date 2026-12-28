// concern: keystore-refusals
/** Renders keystore refusals with safe diagnostics and the original remedy when available. */

import type { Keystore } from '../../../shared/key-store-constants.ts'
import { type SecretFailureKind, SecretStoreError } from '../../../shared/keychain.ts'
import { type Refusal, refusal, renderRefusal } from '../../../shared/refusal.ts'

export function refused(value: Refusal, cause?: unknown): Error {
  const condition =
    cause === undefined ? value.condition : `${value.condition}: ${errorMessage(cause)}`
  return new Error(
    renderRefusal({ ...value, condition }),
    cause === undefined ? undefined : { cause },
  )
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function operationFailure(value: Refusal, cause: unknown): Error {
  if (cause instanceof SecretStoreError && cause.kind !== 'other') {
    // These classified adapter errors contain fixed Bottega text and an inline remedy.
    const [condition, remedy] = cause.message.split('; ', 2)
    if (remedy) {
      return new Error(
        renderRefusal({
          ...value,
          condition: `${value.condition}: ${condition} (${cause.kind})`,
          remedies: [{ kind: 'edit', text: remedy }],
        }),
        { cause },
      )
    }
  }
  if (
    cause instanceof Error &&
    !/^(?:security |Bun\.secrets )/.test(cause.message) &&
    /\nrefusal: [\w.-]+\ncleared by: /.test(cause.message)
  )
    return cause
  return refused(value, cause)
}

export function keychainCause(error: unknown): unknown {
  if (!(error instanceof Error)) return error
  // Read and delete diagnostics can contain arbitrary stderr, including during write verification.
  const failure =
    /^(security (?:find|delete)-generic-password|Bun\.secrets (?:get|delete)) failed with exit code (-?\d+)(?=:|$)/.exec(
      error.message,
    )
  if (!failure) return error
  const kind = error instanceof SecretStoreError ? error.kind : 'other'
  return new Error(`${failure[1]} failed with exit code ${failure[2]} (${kind})`)
}

export function unreadable(
  store: Keystore,
  platform: string,
  item?: string,
  cause?: unknown,
): Error {
  const remedy =
    store === 'file'
      ? 'restore access to the owner-only files and retry'
      : platform === 'darwin'
        ? 'run security unlock-keychain in this same session and retry'
        : 'start and unlock the Secret Service keyring in this session and retry'
  return operationFailure(
    refusal(
      'keystore-switch.unreadable-store',
      `cannot read ${item ? `${item} from ` : ''}the ${store} keystore`,
      { kind: 'edit', text: remedy },
    ),
    cause,
  )
}

export function unreadableSetupKeychain(
  platform: string,
  result: { kind: SecretFailureKind; cause?: unknown },
): Error {
  return unreadable(
    'keychain',
    platform,
    undefined,
    result.cause ?? `keychain read probe failed (${result.kind})`,
  )
}
