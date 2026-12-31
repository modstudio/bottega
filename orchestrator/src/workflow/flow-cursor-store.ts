// concern: flow-backed workflow cursor persistence
import { isDeepStrictEqual } from 'node:util'
import type {
  LifecycleAttemptRecord,
  LifecycleFlowPin,
  LifecycleFlowPosition,
} from '../../../shared/lifecycle-contract.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import type { RecordWriteDestination } from '../record/record-api-client-paths.ts'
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

/** The change and its attempts are separate reads, so a move between them is read again. */
async function readFlow(
  client: LifecycleClient,
  destination: RecordWriteDestination,
  changeId: string,
) {
  let before = await client.getLifecycleChange(changeId, destination)
  if (before.workflowVersionId === null) return null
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
    async read(changeId: string) {
      const saved = await readFlow(client, destination, changeId)
      if (!saved) return null
      const { change, attempts } = saved
      const definition = await readDefinition(change)
      return flowCursorRow(change, attempts, identity, definition)
    },
    write(row: FlowCursorRow, write: FlowCursorWrite) {
      return client.moveLifecycleFlow(row.record_id, flowCursorMove(row, write), destination)
    },
    start(
      change: Pick<Change, 'id' | 'number' | 'ownerSession' | 'epoch' | 'currentStage'>,
      pin: LifecycleFlowPin,
      first: PinnedFlowDefinition['steps'][number],
    ) {
      if (!change.ownerSession) throw new Error(`flow ${change.number} has no lease owner`)
      return client.moveLifecycleFlow(
        change.id,
        {
          session: change.ownerSession,
          epoch: change.epoch,
          pin,
          open: workflowStepOpen(change.id, first, change.currentStage),
        },
        destination,
      )
    },
  }
}
