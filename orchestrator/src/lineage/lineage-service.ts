// concern: lineage service
/** The one application entry for evidence-at-a-commit questions. */

import type { LineageKind, LineageRelation } from './lineage-decision.ts'
import { decideLineage } from './lineage-decision.ts'
import { gitTreesDiffer, inspectGitLineage, type LineageGitRunner } from './lineage-git.ts'
import { recordLineageDecision } from './lineage-history.ts'

export type LineageCheck = ReturnType<typeof decideLineage> & { elapsedMs: number }

export function releaseRequiredPathChanged(
  cwd: string,
  evidence: string,
  target: string,
  git?: LineageGitRunner,
): (relation: LineageRelation) => boolean | undefined {
  return (relation) =>
    relation.kind === 'target-descends'
      ? gitTreesDiffer(cwd, evidence, target, git)
      : undefined
}

export function checkLineage(
  input: {
    cwd: string
    evidence: string
    target: string
    kind: LineageKind
    requiredPathChanged?: boolean
    resolveRequiredPathChanged?: (relation: LineageRelation) => boolean | undefined
    git?: LineageGitRunner
    now?: () => number
  },
  dependencies: { record: typeof recordLineageDecision } = { record: recordLineageDecision },
): LineageCheck {
  const now = input.now ?? (() => performance.now())
  const started = now()
  const relation = inspectGitLineage(input.cwd, input.evidence, input.target, input.git)
  const result = {
    ...decideLineage({
      kind: input.kind,
      relation,
      requiredPathChanged:
        input.requiredPathChanged ?? input.resolveRequiredPathChanged?.(relation),
    }),
    elapsedMs: now() - started,
  }
  dependencies.record({
    evidence: input.evidence,
    target: input.target,
    kind: input.kind,
    result,
  })
  return result
}
