// concern: hosted task-flow write client
/** Routes one task-flow intent through one service call's record write authority. */
import { recordApiClient } from './record-api-client.ts'
import type { RecordWriteDestination } from './record-api-client-paths.ts'
import type { RecordTaskFlowClient } from './record-api-client-task-flow.ts'
import type {
  TaskFlowIntentInput,
  TaskFlowIntentResult,
  TaskFlowLiveIntent,
} from './record-task-flow-write-contract.ts'
import {
  resolveTaskFlowDestination,
  type TaskFlowWriteTarget,
} from './record-task-flow-write-target.ts'
import { applyRecordWriteAuthority } from './record-write-authority.ts'

const methodByIntent = {
  compose: 'composeTaskFlow',
  'stage-update': 'updateTaskFlowStage',
  repin: 'repinTaskFlow',
  advance: 'advanceTaskFlow',
  'await-ruling': 'awaitTaskFlowRuling',
  abandon: 'abandonTaskFlow',
  handoff: 'handoffTaskFlow',
  adopt: 'adoptTaskFlow',
  'attach-text': 'attachTaskFlowText',
  'delete-text': 'deleteTaskFlowText',
  'copy-text': 'copyTaskFlowText',
} as const

export async function writeHostedTaskFlow<K extends TaskFlowLiveIntent>(
  intent: K,
  input: TaskFlowIntentInput<K>,
  target: TaskFlowWriteTarget,
  client: RecordTaskFlowClient = recordApiClient(),
): Promise<TaskFlowIntentResult<K> | null> {
  return applyRecordWriteAuthority(
    {
      local: () => null,
      hosted: async () => {
        const destination = await resolveTaskFlowDestination(target, client)
        const method = client[methodByIntent[intent]] as
          | ((
              body: TaskFlowIntentInput<K>,
              destination: RecordWriteDestination,
            ) => Promise<TaskFlowIntentResult<K>>)
          | undefined
        if (!method)
          throw new Error(
            `record API predates the ${intent} task-flow write; release hosted-api, then retry`,
          )
        return method(input, destination)
      },
    },
    target.database,
  )
}
