// concern: workflow promotion admission adapter
/** Observes checkout containment and applies the pure promotion admission decision. */

import { flagValue } from '../cli/args.ts'
import { isAncestor } from '../lineage/lineage-git.ts'
import type { Project } from '../project/projects.ts'
import { decideWorkflowPromotionAdmission } from './workflow-promotion-admission.ts'

export type PromotionContainsHead = (
  root: string,
  landingBranch: string,
) => { contains: boolean; failure?: string }

export function admittedWorkflowPromotion(input: {
  argv: string[]
  root: string
  project: Project | null
  operatorName: string | null
  containsHead?: PromotionContainsHead
}): { reason: string | undefined; author: string | undefined } {
  const landingBranch = input.project?.settings.trunk?.trim() || null
  let contains = false
  let failure: string | undefined
  if (landingBranch) {
    const observed = input.containsHead
      ? input.containsHead(input.root, landingBranch)
      : (() => {
          const answer = isAncestor(input.root, 'HEAD', landingBranch)
          return {
            contains: answer.kind === 'yes',
            ...(answer.kind === 'cannot-tell'
              ? { failure: `${answer.reason}; establish it with ${answer.establishingCommand}` }
              : {}),
          }
        })()
    contains = observed.contains
    failure = observed.failure
  }
  const fromOperator = input.argv.includes('--from-operator')
  const decision = decideWorkflowPromotionAdmission({
    landingBranch,
    landingBranchContainsHead: contains,
    inspectionFailure: failure,
    fromOperator,
    reason: flagValue(input.argv, 'reason'),
    author: flagValue(input.argv, 'author'),
    operatorName: input.operatorName,
  })
  if (decision.verdict === 'refuse') throw new Error(decision.message)
  return decision
}
