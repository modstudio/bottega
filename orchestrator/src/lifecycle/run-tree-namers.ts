// concern: lifecycle may-release decision
/** Maps what names or owns a run tree into the typed holder facts the release decision reads. */

import type { RunTreeHolderFact } from './run-tree-holder.ts'

export type RunTreeNamer =
  | {
      kind: 'cursor'
      number: number
      workflow: string
      project: string
      /** The cli cursor handle, as workflowCursorReference(...).cli spells it, supplied by the caller. */
      reference: string
    }
  | { kind: 'live-run'; recordId: string }

export function holdersForNamers(
  namers: readonly RunTreeNamer[],
  terminalOwnerRunId: string | null,
): RunTreeHolderFact[] {
  const holders: RunTreeHolderFact[] = namers.map((namer) =>
    namer.kind === 'cursor'
      ? {
          kind: 'cursor-names-tree',
          cursorId: String(namer.number),
          workflow: namer.workflow,
          reference: namer.reference,
        }
      : { kind: 'live-run', runId: namer.recordId },
  )
  if (terminalOwnerRunId !== null)
    holders.push({ kind: 'terminal-run-owner', runId: terminalOwnerRunId })
  return holders
}
