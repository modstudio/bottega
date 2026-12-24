// concern: binary refusal pass adapter
/** Gives hub verbs the orchestrator's refusal pass through hub's port. Knows how to reach the two concerns' modules; must not decide policy itself. */

import type { RefusalPass } from '../hub/src/refusal-pass-port.ts'
import { PLATFORM_SLUG } from '../shared/brand.ts'

/** A hub command registers no store hooks, and the orchestrator store opens for writing only with them. */
function registerStoreHooks(): void {
  const hooks =
    require('../orchestrator/src/runtime/store-hooks.ts') as typeof import('../orchestrator/src/runtime/store-hooks.ts')
  hooks.registerStandardHooks()
}

/** The pass hub asks through; the orchestrator modules load on the first question. */
export const cliRefusalPass: RefusalPass = {
  pass(code, subject) {
    const policy =
      require('../orchestrator/src/refusal-override/refusal-override-policy.ts') as typeof import('../orchestrator/src/refusal-override/refusal-override-policy.ts')
    if (!policy.isPassableRefusalCode(code)) return false
    registerStoreHooks()
    const pass =
      require('../orchestrator/src/refusal-override/refusal-override-pass.ts') as typeof import('../orchestrator/src/refusal-override/refusal-override-pass.ts')
    return pass.passRefusal(code, subject)
  },
  remedy(code) {
    const policy =
      require('../orchestrator/src/refusal-override/refusal-override-policy.ts') as typeof import('../orchestrator/src/refusal-override/refusal-override-policy.ts')
    if (!policy.isPassableRefusalCode(code))
      return {
        kind: 'edit',
        text: `${code} is not a refusal an override can pass; run ${PLATFORM_SLUG} --help`,
      }
    return policy.overrideRemedy(code)
  },
}

/** Installs the adapter into hub's port; the binary's hub entry calls it before hub runs. */
export async function installCliRefusalPass(): Promise<void> {
  const { installRefusalPass } = await import('../hub/src/refusal-pass-port.ts')
  installRefusalPass(cliRefusalPass)
}
