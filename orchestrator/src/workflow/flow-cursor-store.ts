// concern: flow-backed workflow cursor persistence
import type { Database } from 'bun:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type {
  LifecycleAttemptRecord,
  LifecycleFlowMove,
  LifecycleFlowPin,
  LifecycleFlowPosition,
} from '../../../shared/lifecycle-contract.ts'
import { undeclaredProjectSpaceRefusal } from '../../../shared/record-remedies.ts'
import { declaredRecordSpace } from '../project/declared-record-space.ts'
import { projectByName } from '../project/project-read.ts'
import { lifecycleProjectClient } from '../record/lifecycle-client-selection.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import type { RecordWriteDestination } from '../record/record-api-client-paths.ts'
import { RecordApiRequestError } from '../record/record-api-client-response.ts'
import type { RecordTaskFlowClient } from '../record/record-api-client-task-flow.ts'
import { LIFECYCLE_CHANGE_NOT_FOUND } from '../record/record-lifecycle-refusal.ts'
import {
  resolveTaskFlowDestination,
  taskFlowWriteTarget,
} from '../record/record-task-flow-write-target.ts'
import { clearSessionPrompt } from '../session/session-prompt-marker.ts'
import { type FlowCursorWrite, flowCursorMove, workflowStepOpen } from './flow-cursor-move.ts'
import { type FlowCursorRow, flowCursorRow, type PinnedFlowDefinition } from './flow-cursor-row.ts'

const READ_TRIES = 3

type Change = LifecycleFlowPosition['change']
type LifecycleClient = Pick<
  RecordLifecycleClient,
  'getLifecycleChange' | 'listLifecycleAttempts' | 'moveLifecycleFlow'
>

async function readAttempts(
  client: LifecycleClient,
  destination: RecordWriteDestination,
  changeId: string,
) {
  const attempts: LifecycleAttemptRecord[] = []
  let after: string | undefined
  do {
    const page = await client.listLifecycleAttempts({ changeId, after }, destination)
    attempts.push(...page.items)
    after = page.nextCursor ?? undefined
  } while (after !== undefined)
  return attempts
}

/** Read a single pinned lifecycle flow without fetching its steps. */
export async function readFlowChange(
  client: Pick<LifecycleClient, 'getLifecycleChange'>,
  destination: RecordWriteDestination,
  changeId: string,
  projectId?: string,
) {
  const change = await client.getLifecycleChange(changeId, destination).catch((error) => {
    if (
      error instanceof RecordApiRequestError &&
      error.status === 404 &&
      error.condition === LIFECYCLE_CHANGE_NOT_FOUND
    )
      return null
    throw error
  })
  if (!change?.workflowVersionId || !change.catalogueVersionId || change.number === null)
    return null
  return projectId && change.projectId !== projectId ? null : change
}

/** The change and its attempts are separate reads, so a move between them is read again. */
export async function readFlowPosition(
  client: LifecycleClient,
  destination: RecordWriteDestination,
  changeId: string,
  projectId?: string,
) {
  let before = await readFlowChange(client, destination, changeId, projectId)
  if (!before) return null
  for (let tries = 0; tries < READ_TRIES; tries += 1) {
    const attempts = await readAttempts(client, destination, changeId)
    const change = await client.getLifecycleChange(changeId, destination)
    const open = attempts.filter(
      ({ step, status }) => step != null && (status === 'running' || status === 'waiting'),
    )
    if (isDeepStrictEqual(before, change) && open.length < 2) return { change, attempts }
    before = change
  }
  throw new Error(`flow ${before.number} kept changing while it was read; run the command again`)
}

export function flowCursorStore(
  client: LifecycleClient,
  destination: RecordWriteDestination,
  identity: { project: string; taskRecordId: string | null },
  readDefinition: (change: Change) => PinnedFlowDefinition | Promise<PinnedFlowDefinition>,
) {
  return {
    async read(
      changeId: string,
      resolveTaskId?: (key: string) => Promise<string>,
      projectId?: string,
    ) {
      const saved = await readFlowPosition(client, destination, changeId, projectId)
      if (!saved) return null
      const { change, attempts } = saved
      const definition = await readDefinition(change)
      const taskRecordId =
        change.taskKey && resolveTaskId
          ? await resolveTaskId(change.taskKey)
          : identity.taskRecordId
      return flowCursorRow(change, attempts, { ...identity, taskRecordId }, definition)
    },
    async write(row: FlowCursorRow, write: FlowCursorWrite) {
      const move = flowCursorMove(row, write)
      const result = await client.moveLifecycleFlow(row.record_id, move, destination)
      if (move.close && !move.open) clearSessionPrompt(row.session_id)
      return result
    },
    start(
      change: Pick<Change, 'id' | 'number' | 'ownerSession' | 'epoch' | 'currentStage' | 'taskKey'>,
      pin: LifecycleFlowPin,
      first: PinnedFlowDefinition['steps'][number],
      outputs?: NonNullable<LifecycleFlowMove['open']>['outputs'],
    ) {
      if (!change.ownerSession) throw new Error(`flow ${change.number} has no lease owner`)
      return client.moveLifecycleFlow(
        change.id,
        {
          session: change.ownerSession,
          epoch: change.epoch,
          pin,
          open: {
            ...workflowStepOpen(change.id, first, change.currentStage, change.taskKey),
            outputs,
          },
        },
        destination,
      )
    },
  }
}

function declaredReadSpace(project: NonNullable<ReturnType<typeof projectByName>>) {
  // The record authenticates the declared destination slug or id on the read itself.
  const declared = declaredRecordSpace(project.settings)
  if (!declared) throw new Error(undeclaredProjectSpaceRefusal(project.name))
  return declared
}

export async function flowProjectClient(
  project: string,
  database: Database,
  overrides?: RecordTaskFlowClient,
  readOnly = false,
) {
  const registered = projectByName(project, database)
  if (!registered) throw new Error(`project ${project} is not registered; register it, then retry`)
  const selected = await lifecycleProjectClient(registered, {
    database,
    hostedDestination: async () =>
      readOnly
        ? declaredReadSpace(registered)
        : (await resolveTaskFlowDestination(taskFlowWriteTarget(project, database), overrides))
            .destinationSpaceId,
  })
  const client = selected.local ? selected.client : { ...selected.client, ...overrides }
  return { client, destination: selected.destination, project: registered }
}
