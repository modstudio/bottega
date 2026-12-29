// concern: resolve run workspace admission facts

import {
  admitTreeCreation,
  type VerifiedTreeDestination,
} from '../lifecycle/tree-creation-admission.ts'
import { projectAt, projectByName } from '../project/projects.ts'
import { startedByUserIdForRun } from '../record/record-attribution.ts'
import { assertBranchHasNoAliveOwner } from './branch-owner-guard.ts'
import { inheritedRunFacts } from './run-claim-inheritance.ts'
import type { RunOptions } from './run-options.ts'
import { resumeFacts } from './run-resume-kind.ts'

export function admitRunTree(input: {
  cwd: string
  writesJob: boolean
  attaches: boolean
  options: Pick<RunOptions, 'repo' | 'key' | 'resume' | 'canonEvaluation'>
  verified?: VerifiedTreeDestination
}) {
  const { options, cwd, writesJob, attaches } = input
  const parent = options.resume?.parent
  const retained =
    resumeFacts(options.resume?.kind ?? null, '', parent ?? null).workspaceSource === 'retained'
  return admitTreeCreation(
    {
      writesJob,
      attaches,
      canonEvaluation: options.canonEvaluation,
      project: options.repo ? projectByName(options.repo) : projectAt(cwd),
      key:
        (parent && retained ? inheritedRunFacts(parent)?.launch_key : null) ?? options.key ?? null,
    },
    input.verified,
  )
}

export async function prepareRunTreeAdmission(opts: RunOptions, cwd: string, writesJob: boolean) {
  const admission = await admitRunTree({
    cwd,
    writesJob,
    options: opts,
    attaches: Boolean(opts.resume?.worktree ?? opts.resolvedTaskBranch?.worktree),
    verified: opts.verifiedTreeDestination,
  })
  const verifiedTreeDestination = admission.kind === 'change' ? admission.destination : undefined
  const startedByUserId = opts.reserveId
    ? null
    : (verifiedTreeDestination?.userId ?? (await startedByUserIdForRun(false)))
  return { verifiedTreeDestination, startedByUserId }
}

export function assertNonChangeBranchHasNoAliveOwner(
  creation: Awaited<ReturnType<typeof admitRunTree>>,
  input: Parameters<typeof assertBranchHasNoAliveOwner>[0],
) {
  if (creation.kind !== 'change') assertBranchHasNoAliveOwner(input)
}

export async function admitRebuiltRunTree(
  project: Parameters<typeof admitTreeCreation>[0]['project'],
  key: string | null,
) {
  const creation = await admitTreeCreation({ writesJob: true, attaches: false, project, key })
  return creation.kind === 'change' ? creation.destination : undefined
}
