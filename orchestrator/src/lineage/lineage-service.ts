// concern: lineage service
/** The one application entry for evidence-at-a-commit questions. */

import type { LineageKind } from './lineage-decision.ts'
import { decideLineage } from './lineage-decision.ts'
import { inspectGitLineage, type LineageGitRunner } from './lineage-git.ts'

export type LineageCheck = ReturnType<typeof decideLineage> & { elapsedMs: number }

export function checkLineage(input: {
  cwd: string
  evidence: string
  target: string
  kind: LineageKind
  requiredPathChanged?: boolean
  git?: LineageGitRunner
  now?: () => number
}): LineageCheck {
  const now = input.now ?? (() => performance.now())
  const started = now()
  const relation = inspectGitLineage(input.cwd, input.evidence, input.target, input.git)
  return {
    ...decideLineage({
      kind: input.kind,
      relation,
      requiredPathChanged: input.requiredPathChanged,
    }),
    elapsedMs: now() - started,
  }
}
