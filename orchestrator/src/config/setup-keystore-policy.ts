// concern: setup-keystore-policy
/** Decides whether setup can use the keychain, fall back to files, or must refuse. */

import type { SecretFailureKind, UsableKeychainProbeResult } from '../../../shared/keychain.ts'
import type { RecordSessionStamp } from '../../../shared/record-session.ts'

type SetupKeystoreDecision =
  | { kind: 'keychain' }
  | { kind: 'file' }
  | { kind: 'refuse'; failure: { kind: SecretFailureKind; cause?: unknown } }

export function decideSetupKeystore(
  platform: string,
  useDefault: boolean,
  probe: UsableKeychainProbeResult & { cause?: unknown },
  stamp: RecordSessionStamp,
): SetupKeystoreDecision {
  if (probe.usable) return { kind: 'keychain' }
  if (
    platform === 'linux' &&
    useDefault &&
    (probe.kind === 'libsecret-missing' || probe.kind === 'no-session-bus') &&
    stamp === null
  )
    return { kind: 'file' }
  return { kind: 'refuse', failure: probe }
}
