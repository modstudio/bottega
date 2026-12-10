// concern: credential-presentation
/** Presents typed credential identities for the orchestrator's credential commands. */

import type { CredentialBinding, CredentialPayer } from '../../../shared/credential.ts'

const CREDENTIAL_HINT_MIN_LENGTH = 20

export const CREDENTIAL_SLOTS = [
  'personal@project',
  'shared@project',
  'personal@space',
  'shared@space',
  'personal@account',
] as const satisfies readonly `${CredentialPayer}@${CredentialBinding}`[]

export function credentialHint(value: string): string {
  return value.length >= CREDENTIAL_HINT_MIN_LENGTH
    ? `${value.slice(0, 4)}…${value.slice(-4)}`
    : `${value.length} characters`
}
