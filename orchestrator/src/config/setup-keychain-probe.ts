// concern: setup-keychain-probe
/** Checks whether setup can read the platform keychain and each managed credential. */

import type { ConfigEnvironment } from '../../../shared/config-directory.ts'
import {
  probeMachineKeychain,
  SecretStoreError,
  type UsableKeychainProbeResult,
} from '../../../shared/keychain.ts'
import { credentials } from './keystore-credentials.ts'
import { keychainCause } from './keystore-refusals.ts'

type SetupProbe = UsableKeychainProbeResult & { cause?: unknown }

export function probeSetupKeychain(env: ConfigEnvironment): SetupProbe {
  try {
    const probe = probeMachineKeychain()
    if (!probe.usable) return probe
    for (const item of credentials(env)) item.read('keychain')
    return { usable: true }
  } catch (error) {
    return {
      usable: false,
      kind: error instanceof SecretStoreError ? error.kind : 'other',
      cause: keychainCause(error),
    }
  }
}
