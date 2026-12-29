// concern: creation admission for repository worktrees

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { RECORD_SIGN_IN_REMEDY } from '../../../shared/record-remedies.ts'
import { type RefusalRemedy, refusal, renderRefusalLine } from '../../../shared/refusal.ts'
import { declaredRecordSpace } from '../project/declared-record-space.ts'
import type { Project } from '../project/project-read.ts'
import { RecordApiRequestError, recordApiClient } from '../record/record-api-client.ts'
import {
  ProjectRecordDestinationRefusal,
  requireProjectRecordDestination,
} from '../record/record-project-destination-client.ts'

type Request = {
  writesJob: boolean
  attaches: boolean
  canonEvaluation?: boolean
  project: Project | null
  key: string | null
  recordedBranch?: string | null
}

/** A resume or task-branch checkout is an attachment. Caller and isolated directories alone are not. */
export function attachesExistingTree(
  resumeWorktree: { path: string } | null | undefined,
  taskWorktree: { path: string } | null | undefined,
): boolean {
  return Boolean(resumeWorktree ?? taskWorktree)
}

export type VerifiedTreeDestination = {
  projectId: string
  declaredSpace: string | null
  destinationSpaceId: string
  userId: string
}

type Destination = VerifiedTreeDestination | { remedy: string } | null

function treeCreationDecision(input: Request, destination: Destination) {
  if (!input.writesJob || input.attaches) return { kind: 'reader' } as const
  if (input.canonEvaluation) return { kind: 'evaluation' } as const

  const missing: string[] = []
  const remedies: RefusalRemedy[] = []
  if (!input.project) {
    missing.push('registered project')
    remedies.push({ kind: 'command', argv: [PLATFORM_SLUG, 'project', 'add', '<path>'] })
  }
  if (destination && 'remedy' in destination) {
    missing.push('hosted record destination')
    remedies.push({ kind: 'edit', text: destination.remedy })
  }
  if (!input.key) {
    missing.push('task key')
    remedies.push(
      input.recordedBranch === undefined
        ? { kind: 'edit', text: 'pass --key <KEY>' }
        : {
            kind: 'command',
            argv: [
              PLATFORM_SLUG,
              'run',
              'start',
              'implement',
              '--key',
              '<KEY>',
              '--base',
              input.recordedBranch ?? '<branch>',
              ...(input.project ? ['--repo', input.project.name] : []),
            ],
          },
    )
  }
  if (input.project?.settings.worktree?.create) {
    missing.push('change-owned command-template creation is not implemented')
    remedies.push({
      kind: 'edit',
      text: `use a tracked recipe. Run \`${PLATFORM_SLUG} project set ${input.project.name} --settings '{"worktree":{"create":null,"recipePath":"<path>"}}'\``,
    })
  }
  if (missing.length)
    return {
      kind: 'refused',
      refusal: refusal(
        'tree.legacy-path-retired',
        `cannot create a writing tree: ${missing.join('; ')}`,
        remedies,
      ),
    } as const
  if (!input.project || !input.key || !destination || 'remedy' in destination)
    throw new Error('writing tree admission is missing resolved facts')
  return { kind: 'change', project: input.project, key: input.key, destination } as const
}

async function hostedTreeDestination(project: Project): Promise<Destination> {
  try {
    let userId = ''
    const destinationSpaceId = await requireProjectRecordDestination(
      project.name,
      project.settings,
      {
        whoami: async () => {
          const identity = await recordApiClient().whoami()
          userId = String(identity.user.id)
          return identity
        },
      },
      { refuseUndeclaredLocally: true },
    )
    return {
      projectId: project.recordId,
      declaredSpace: declaredRecordSpace(project.settings),
      destinationSpaceId,
      userId,
    }
  } catch (error) {
    if (error instanceof ProjectRecordDestinationRefusal) return { remedy: error.message }
    if (
      error instanceof RecordApiRequestError &&
      (error.status === 401 || error.message === RECORD_SIGN_IN_REMEDY)
    )
      return { remedy: RECORD_SIGN_IN_REMEDY }
    throw error
  }
}

export async function admitTreeCreation(input: Request, verified?: VerifiedTreeDestination) {
  const project = input.project
  const destination =
    input.writesJob && !input.attaches && !input.canonEvaluation && project
      ? verified?.projectId === project.recordId &&
        verified.declaredSpace === declaredRecordSpace(project.settings)
        ? verified
        : await hostedTreeDestination(project)
      : null
  const decision = treeCreationDecision(input, destination)
  if (decision.kind === 'refused') throw new Error(renderRefusalLine(decision.refusal))
  return decision
}
