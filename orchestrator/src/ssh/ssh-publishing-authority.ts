// concern: SSH publishing identity and signing authority
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { credentialMachineTrustCommands } from '../../../shared/credential-machine-trust.ts'
import type { MachineSigningKeyPair } from '../../../shared/machine-signing-key.ts'
import { refusal } from '../../../shared/refusal.ts'
import { bytesEqual, type TrustState } from '../../../shared/trust-log.ts'
import type { RecordApiClient } from '../record/record-api-client.ts'
import { RefusalError } from '../refusal-error.ts'

function signerId(state: TrustState, publicKey: Uint8Array): string | null {
  for (const [id, trusted] of state.keys) {
    if (bytesEqual(trusted.signingPublicKey, publicKey)) return id
  }
  return null
}

export async function publishingAuthority(deps: {
  client: Pick<RecordApiClient, 'whoami'>
  trustState(spaceId: string): Promise<TrustState | null>
  signingKey(): MachineSigningKeyPair | null
}) {
  const identity = await deps.client.whoami()
  if (!identity.personalSpaceId) {
    throw new RefusalError(
      refusal('ssh.publish.personal-space-missing', 'record session has no personal space', {
        kind: 'command',
        argv: [PLATFORM_SLUG, 'record', 'sign-in'],
      }),
    )
  }
  const trustState = await deps.trustState(identity.personalSpaceId)
  if (!trustState) {
    throw new RefusalError(
      refusal(
        'ssh.publish.trust-log-unverified',
        'refusing SSH host publish: personal space has no verified trust log',
        {
          kind: 'edit',
          text: `anchor the personal space trust log, then retry ${PLATFORM_SLUG} machine update`,
        },
      ),
    )
  }
  const signing = deps.signingKey()
  if (!signing) {
    throw new RefusalError(
      refusal('ssh.publish.signing-key-missing', 'machine signing key is not initialized', {
        kind: 'edit',
        text: `run ${credentialMachineTrustCommands({ space: '<slug>' }).init}, then retry ${PLATFORM_SLUG} machine update`,
      }),
    )
  }
  const signer = signerId(trustState, signing.publicKey)
  if (!signer) {
    throw new RefusalError(
      refusal(
        'ssh.publish.signer-untrusted',
        'refusing SSH host publish: this machine signing key is not trusted',
        {
          kind: 'edit',
          text: `approve this machine in the personal space, then retry ${PLATFORM_SLUG} machine update`,
        },
      ),
    )
  }
  return { spaceId: identity.personalSpaceId, signer, signing, trustState }
}
