// concern: binary write gate adapter
/** Gives hub text writes the machine's prose setting and counts their refusals through hub's port. Knows how to reach the two concerns' modules; must not decide policy itself. */

import type { WriteGatePort } from '../hub/src/write-gate-port.ts'
import { WRITE_REFUSAL_KEY_PREFIX } from '../shared/write-refusal-key.ts'

/** A hub command registers no store hooks, and the orchestrator store opens for writing only with them. */
function registerStoreHooks(): void {
  const hooks =
    require('../orchestrator/src/runtime/store-hooks.ts') as typeof import('../orchestrator/src/runtime/store-hooks.ts')
  hooks.registerStandardHooks()
}

/** The orchestrator modules load on the first question. */
export const cliWriteGatePort: WriteGatePort = {
  prose() {
    registerStoreHooks()
    const session =
      require('../orchestrator/src/record/record-session.ts') as typeof import('../orchestrator/src/record/record-session.ts')
    const prose =
      require('../orchestrator/src/prose-service.ts') as typeof import('../orchestrator/src/prose-service.ts')
    return {
      enabled: prose.proseCheckEnabled(),
      displayName: session.cachedSignedInRecordUser()?.name ?? null,
    }
  },
  recordRefusal(code) {
    try {
      registerStoreHooks()
      const database =
        require('../orchestrator/src/database/db.ts') as typeof import('../orchestrator/src/database/db.ts')
      // A hub command has not opened the store, so the count takes its own connection.
      database.tryWriteContention(
        {
          resourceKind: 'store',
          resourceKey: `${WRITE_REFUSAL_KEY_PREFIX}${code}`,
          eventKind: 'refusal',
        },
        { busyTimeoutMs: 0 },
      )
    } catch {
      // Counting must never replace the refusal it counts.
    }
  },
}

/** Installs the adapter into hub's port; the binary's hub entry calls it before hub runs. */
export async function installCliWriteGate(): Promise<void> {
  const { installWriteGatePort } = await import('../hub/src/write-gate-port.ts')
  installWriteGatePort(cliWriteGatePort)
}
