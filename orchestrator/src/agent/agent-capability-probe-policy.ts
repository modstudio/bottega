// concern: observed registration capability policy
import { BUILTIN_AGENTS } from './agents.ts'
import type { Caps } from './capabilities.ts'

/** ACP capabilities are probe-owned; CLI capabilities remain declaration-owned. */
export function observedCapabilityPolicy(
  transport: 'cli' | 'acp',
  observation: boolean | null | undefined,
): { requiresObservation: boolean; value: boolean | null; jobSuccess: boolean } {
  const requiresObservation = transport === 'acp'
  return {
    requiresObservation,
    value: requiresObservation && observation != null ? observation : null,
    jobSuccess: !requiresObservation || observation === true,
  }
}

type AbilityOwnerRow = { harness: string; backend: string | null; transport: 'cli' | 'acp' }

/**
 * The abilities a row takes from its harness's built-in declaration, or null
 * when no declaration owns them. An identity change passes the row it replaces:
 * a row that moved to another harness, backend or transport inherits nothing.
 */
export function declaredAbilities(
  row: AbilityOwnerRow,
  replaced: AbilityOwnerRow = row,
): Pick<Caps, 'writesRepo' | 'resumable'> | null {
  if (row.transport !== 'cli' || row.backend !== 'vendor') return null
  if (
    row.harness !== replaced.harness ||
    row.backend !== replaced.backend ||
    row.transport !== replaced.transport
  )
    return null
  const declared = BUILTIN_AGENTS[row.harness]?.caps
  return declared ? { writesRepo: declared.writesRepo, resumable: declared.resumable } : null
}
