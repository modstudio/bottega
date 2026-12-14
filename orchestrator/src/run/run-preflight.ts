// concern: run preflight input composition
import { preflight } from '../dispatch/dispatch-preflight.ts'
import * as rt from '../review/review-target.ts'
import type { RunOptions } from './run-options.ts'

/** Compose review and dispatch preflight facts before any run resource exists. */
export function prepareRunPreflight(
  opts: RunOptions,
  callerCwd: string,
  runProjectName: string | null,
  firstTurn: boolean,
  findings: boolean,
) {
  const reviewTarget =
    opts.resolvedReviewTarget ??
    rt.resolveReviewTarget(opts.job, callerCwd, opts.review, opts.carry, opts.key)
  const seed = preflight(
    opts.job,
    callerCwd,
    opts.seed,
    opts.key,
    opts.base,
    !firstTurn,
    opts.reserveId !== undefined,
    opts.lens,
    reviewTarget ? undefined : opts.review,
    opts.carry,
    runProjectName ?? undefined,
    reviewTarget !== null,
  )
  return {
    reviewTarget,
    seed,
    implicitReview: rt.implicitReviewClaim(callerCwd, !!reviewTarget, findings),
  }
}
