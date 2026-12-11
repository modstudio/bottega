// concern: pull-request
/** Pure admission for the class guard declared by a measured defect fix. */

import { isAbsolute, join, relative, sep } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { type Refusal, refusal } from '../../../shared/refusal.ts'
import { shellQuote } from '../../../shared/shell-quote.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'
import {
  checkoutRelativePath,
  classMeasurementSucceeded,
  creditedMeasurementCommands,
  measuredCountFromOutput,
} from '../workflow/workflow-class-measured-floor.ts'

export type ClassGuardMeasurement = { className: string; command: string; count: number }
export type ClassGuardExec = {
  command: string
  cwd: string
  output: string
  exitCode: number
  createdAt: string
}

type AllowedClassGuardDecision = { kind: 'allow' }
type RefusedClassGuardDecision = {
  kind: 'refuse'
  refusal: Refusal
}

type PullRequestClassGuardInput = {
  body: string
  measurement?: ClassGuardMeasurement
  implementClosedAt?: string
  execs: readonly ClassGuardExec[]
  worktree?: string
  checkoutRoots: readonly string[]
  measurementCwd?: string
}

function classGuardRefusal(denied: Refusal): RefusedClassGuardDecision {
  return { kind: 'refuse', refusal: denied }
}

export type ClassGuardDecision = AllowedClassGuardDecision | RefusedClassGuardDecision

const rerun = (cwd: string, command: string) =>
  `${PLATFORM_SLUG} workflow exec --cwd ${shellQuote(cwd)} -- ${command}`

function isPathInside(root: string, candidate: string): boolean {
  const path = relative(root, candidate)
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path))
}

function measurementRerunCwd(input: {
  measurementCwd?: string
  worktree: string
  checkoutRoots: readonly string[]
}): string {
  const measurementCwd = input.measurementCwd
  if (!measurementCwd) return input.worktree
  const containingRoot = [...input.checkoutRoots, input.worktree]
    .filter((root) => isPathInside(root, measurementCwd))
    .sort((left, right) => right.length - left.length)[0]
  if (!containingRoot) return input.worktree
  const directory = checkoutRelativePath(measurementCwd, containingRoot)
  return directory === '.' ? input.worktree : join(input.worktree, directory)
}

export function decidePullRequestClassGuard(input: PullRequestClassGuardInput): ClassGuardDecision {
  const measurement = input.measurement
  if (!measurement) return { kind: 'allow' }
  const line = input.body.split(/\r?\n/).find((candidate) => candidate.startsWith('Class guard:'))
  if (!line)
    return classGuardRefusal(
      refusal(
        'pull-request.class-guard-line-missing',
        'fix-defect pull request body is missing `Class guard: <guard name> (before <N>, after <M>)`',
        overrideRemedy('pull-request.class-guard-line-missing'),
      ),
    )
  const parsed = /^Class guard:\s*(.*?)\s*\(before (\d+), after (\d+)\)$/.exec(line)
  if (!parsed)
    return classGuardRefusal(
      refusal(
        'pull-request.class-guard-line-malformed',
        'the Class guard line must be exactly `Class guard: <guard name> (before <N>, after <M>)`',
        overrideRemedy('pull-request.class-guard-line-malformed'),
      ),
    )
  if (!parsed[1]?.trim())
    return classGuardRefusal(
      refusal(
        'pull-request.class-guard-name-missing',
        'the Class guard line is missing the guard name',
        overrideRemedy('pull-request.class-guard-name-missing'),
      ),
    )
  if (Number(parsed[2]) !== measurement.count)
    return classGuardRefusal(
      refusal(
        'pull-request.class-guard-before-count-mismatch',
        `the Class guard before count must equal the measure-class count ${measurement.count}`,
        overrideRemedy('pull-request.class-guard-before-count-mismatch'),
      ),
    )
  if (!input.worktree)
    return classGuardRefusal(
      refusal(
        'pull-request.class-guard-worktree-missing',
        `the Class guard rerun location cannot be established; compose the fix-defect cursor with \`--arg worktree=<path>\`, or run \`${PLATFORM_SLUG} pr create\` from the branch's worktree`,
        overrideRemedy('pull-request.class-guard-worktree-missing'),
      ),
    )
  const worktree = input.worktree
  const creditedCommands = creditedMeasurementCommands(measurement.command, input.checkoutRoots)
  const rerunCommand = creditedCommands.at(-1)!
  const rerunCwd = measurementRerunCwd({
    measurementCwd: input.measurementCwd,
    worktree,
    checkoutRoots: input.checkoutRoots,
  })
  const matchingExecs = input.execs.filter(
    (entry) =>
      creditedCommands.includes(entry.command) &&
      classMeasurementSucceeded(entry) &&
      (!input.implementClosedAt || entry.createdAt >= input.implementClosedAt),
  )
  const afterExec = matchingExecs.find((entry) => entry.cwd === rerunCwd)
  if (!afterExec)
    return classGuardRefusal(
      refusal(
        'pull-request.class-guard-measurement-missing',
        matchingExecs.length
          ? `the Class guard post-implement measurement did not run in worktree ${worktree}; run \`${rerun(rerunCwd, rerunCommand)}\``
          : `the Class guard has no successful post-implement measurement; run \`${rerun(rerunCwd, rerunCommand)}\``,
        overrideRemedy('pull-request.class-guard-measurement-missing'),
      ),
    )
  const afterCount = measuredCountFromOutput(afterExec.output)
  if (afterCount === null || Number(parsed[3]) !== afterCount)
    return classGuardRefusal(
      refusal(
        'pull-request.class-guard-after-count-mismatch',
        `the Class guard after count must equal the post-implement measurement${afterCount === null ? '' : ` ${afterCount}`}; rerun \`${rerun(rerunCwd, rerunCommand)}\` and update the line`,
        overrideRemedy('pull-request.class-guard-after-count-mismatch'),
      ),
    )
  return { kind: 'allow' }
}
