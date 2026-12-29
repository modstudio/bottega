// concern: resolve run workspace admission facts

import { admitTreeCreation, attachesExistingTree } from '../lifecycle/tree-creation-admission.ts'
import { projectAt } from '../project/projects.ts'
import { startedByUserIdForRun } from '../record/record-attribution.ts'
import { assertBranchHasNoAliveOwner } from './branch-owner-guard.ts'
import { inheritedRunFacts } from './run-claim-inheritance.ts'
import type { RunOptions } from './run-options.ts'
import { resumeFacts } from './run-resume-kind.ts'

type AdmissionOptions = Pick<
  RunOptions,
  'repo' | 'key' | 'resume' | 'canonEvaluation' | 'resolvedTaskBranch' | 'verifiedTreeDestination'
>

export function admitRunTree(input: {
  cwd: string
  writesJob: boolean
  options: AdmissionOptions
}) {
  const { options, cwd, writesJob } = input
  const cwdProject = projectAt(cwd)
  const project = !options.repo || cwdProject?.name === options.repo ? cwdProject : null
  const parent = options.resume?.parent
  const retained =
    resumeFacts(options.resume?.kind ?? null, '', parent ?? null).workspaceSource === 'retained'
  return admitTreeCreation(
    {
      writesJob,
      attaches: attachesExistingTree(
        options.resume?.worktree,
        options.resolvedTaskBranch?.worktree,
      ),
      canonEvaluation: options.canonEvaluation,
      project,
      key:
        (parent && retained ? inheritedRunFacts(parent)?.launch_key : null) ?? options.key ?? null,
    },
    options.verifiedTreeDestination,
  )
}

export async function prepareRunTreeAdmission(
  options: AdmissionOptions & Pick<RunOptions, 'reserveId'>,
  cwd: string,
  writesJob: boolean,
) {
  const admission = await admitRunTree({ cwd, writesJob, options })
  const verifiedTreeDestination = admission.kind === 'change' ? admission.destination : undefined
  const startedByUserId = options.reserveId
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
  recordedBranch: string | null,
) {
  const creation = await admitTreeCreation({
    writesJob: true,
    attaches: false,
    project,
    key,
    recordedBranch,
  })
  return creation.kind === 'change' ? creation.destination : undefined
}
