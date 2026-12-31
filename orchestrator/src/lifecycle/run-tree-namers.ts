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
      flow?: true
    }
  | { kind: 'live-run'; recordId: string }
  | Extract<RunTreeHolderFact, { kind: 'issue-lease' }>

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
          ...(namer.flow ? { flow: true as const } : {}),
        }
      : namer.kind === 'live-run'
        ? { kind: 'live-run', runId: namer.recordId }
        : namer,
  )
  if (terminalOwnerRunId !== null)
    holders.push({ kind: 'terminal-run-owner', runId: terminalOwnerRunId })
  return holders
}

/** Whether a release may pass a cursor that names its tree: never, always, or once landing is proven. */
export type NamedTreeRule = 'hold' | 'proceed' | 'landed'

export function passesNamedTree(rule: NamedTreeRule, landed: boolean): boolean {
  return rule === 'proceed' || (rule === 'landed' && landed)
}

/** The holders a release answers to. One that passes a naming cursor still answers to a live run. */
export function releaseHolders(
  holders: readonly RunTreeHolderFact[],
  passesCursor: boolean,
): readonly RunTreeHolderFact[] {
  return passesCursor ? holders.filter((fact) => fact.kind !== 'cursor-names-tree') : holders
}
