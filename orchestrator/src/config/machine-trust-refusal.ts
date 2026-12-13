// concern: machine-trust-refusal
/** Separates repairable missing registration from irrevocable machine-key revocation. */
import {
  credentialMachineTrustCommands,
  machineApproveCommand,
  machineJoinCommand,
} from '../../../shared/credential-machine-trust.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import type { TrustedKeys } from '../../../shared/trust-log-keys.ts'

type RegisteredMachineKey = { revokedAt: string | null }

const localTrustLogRemedy = (spaceSlug: string) =>
  `on this machine run \`${machineJoinCommand(spaceSlug)}\`, then on a machine the trust log already trusts run \`${machineApproveCommand(spaceSlug)}\` with the code it prints`

const targetTrustLogRemedy = (spaceSlug: string) =>
  `on that machine run \`${machineJoinCommand(spaceSlug)}\`, then on a machine the trust log already trusts run \`${machineApproveCommand(spaceSlug)}\` with the code it prints`

const missingLocalTrustLogKeyRefusal = (keyId: string, spaceSlug: string) =>
  renderRefusal(
    refusal(
      'config.local-key-not-in-trust-log',
      `this machine's key ${keyId} is not listed in the space's machine trust log`,
      {
        kind: 'edit',
        text: localTrustLogRemedy(spaceSlug),
      },
    ),
  )

export const missingTrustLogKeyRefusal = (keyId: string, spaceSlug: string) =>
  renderRefusal(
    refusal('config.key-not-in-trust-log', `the space's machine trust log does not list ${keyId}`, {
      kind: 'edit',
      text: targetTrustLogRemedy(spaceSlug),
    }),
  )

export const anchoredWrapSenderRefusal = (dekId: string, spaceSlug: string, senderKeyId: string) =>
  renderRefusal(
    refusal(
      'config.dek-wrapper-not-in-trust-log',
      `data key ${dekId} in record space ${spaceSlug} was wrapped by ${senderKeyId}, which the space's machine trust log does not list`,
      { kind: 'edit', text: localTrustLogRemedy(spaceSlug) },
    ),
  )

export function anchoredTrustRefusal(
  trust: { anchored: boolean; keys: TrustedKeys },
  keyIds: { local: string; target: string },
  spaceSlug: string,
): string | null {
  if (!trust.anchored) return null
  if (!trust.keys[keyIds.local]) return missingLocalTrustLogKeyRefusal(keyIds.local, spaceSlug)
  if (!trust.keys[keyIds.target]) return missingTrustLogKeyRefusal(keyIds.target, spaceSlug)
  return null
}

export function machineTrustRefusal(
  keyId: string,
  registered: RegisteredMachineKey | undefined,
  spaceSlug: string,
): string | null {
  const commands = credentialMachineTrustCommands({ space: spaceSlug })
  const registerCommand = commands.register
  const trustCommand = commands.trust
  const trustAgain = `trust it again with \`${trustCommand}\``
  const trustNewKey = `trust the new key with \`${trustCommand}\``
  if (!registered)
    return renderRefusal(
      refusal(
        'config.machine-key-unregistered',
        `machine key ${keyId} is not registered in this space`,
        {
          kind: 'edit',
          text: `on that machine run \`${registerCommand}\`, then ${trustAgain}`,
        },
      ),
    )
  if (registered.revokedAt)
    return renderRefusal(
      refusal(
        'config.machine-key-revoked',
        `machine key ${keyId} was revoked in this space and cannot be trusted again`,
        {
          kind: 'edit',
          text: `on that machine run \`${commands.init}\` to make a new key, then \`${registerCommand}\`, and ${trustNewKey}`,
        },
      ),
    )
  return null
}
