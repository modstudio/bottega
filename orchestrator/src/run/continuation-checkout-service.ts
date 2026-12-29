// concern: continuation checkout adapter
/** Resolves the root-recorded project and applies the pure checkout decision. */

import { type Project, projectByName } from '../project/projects.ts'
import { continuationCheckoutDecision } from './continuation-checkout.ts'
import { admitRebuiltRunTree } from './run-tree-admission.ts'

type CheckoutInput = {
  rootId: string
  operation: 'continued' | 'answered' | 'retried'
  requiresRepo: boolean
  latestCwd: string | null
  rootCwd: string | null
  rootRepo: string | null
}

function resolveContinuationCheckout(input: CheckoutInput, project: Project | null) {
  const decision = continuationCheckoutDecision({
    requiresRepo: input.requiresRepo,
    latestCwd: input.latestCwd,
    rootCwd: input.rootCwd,
    rootProjectPath: project?.path ?? null,
  })
  if (decision.action === 'refuse') {
    const detail =
      decision.reason === 'missing-recorded-cwd'
        ? 'its chain has no recorded working directory'
        : 'its chain has no available registered repository identity'
    throw new Error(
      `run ${input.rootId} cannot be ${input.operation}: ${detail}; dispatch a new run`,
    )
  }
  return { cwd: decision.cwd, project }
}

function recordedCheckoutProject(input: CheckoutInput) {
  return input.rootRepo ? projectByName(input.rootRepo) : null
}

export function requireContinuationCheckout(input: CheckoutInput) {
  return resolveContinuationCheckout(input, recordedCheckoutProject(input))
}

export async function admittedContinuationCheckout(
  input: CheckoutInput,
  writer: { writesRepo: boolean; launchKey: string | null; recordedBranch: string | null },
) {
  const project = recordedCheckoutProject(input)
  if (writer.writesRepo && !project)
    await admitRebuiltRunTree(null, writer.launchKey, writer.recordedBranch)
  return resolveContinuationCheckout(input, project)
}

export function continuationCheckoutForAnswer(input: {
  rootId: string
  skipResume: boolean
  ownersLive: boolean
  requiresRepo: boolean
  latestCwd: string | null
  rootCwd: string | null
  rootRepo: string | null
}): ReturnType<typeof requireContinuationCheckout> | null {
  if (input.skipResume || input.ownersLive) return null
  return requireContinuationCheckout({
    rootId: input.rootId,
    operation: 'answered',
    requiresRepo: input.requiresRepo,
    latestCwd: input.latestCwd,
    rootCwd: input.rootCwd,
    rootRepo: input.rootRepo,
  })
}

export function continuationCheckoutForRetry(
  neverStarted: boolean,
  input: Omit<Parameters<typeof requireContinuationCheckout>[0], 'operation'>,
): ReturnType<typeof requireContinuationCheckout> | null {
  if (neverStarted) return null
  return requireContinuationCheckout({ ...input, operation: 'retried' })
}
