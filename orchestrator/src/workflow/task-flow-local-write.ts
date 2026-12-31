// concern: task-flow local write selection
import type { Database } from 'bun:sqlite'
import { writeTransaction } from '../database/db.ts'
import type {
  TaskFlowIntentResult,
  TaskFlowLiveIntent,
} from '../record/record-task-flow-write-contract.ts'
import {
  currentRecordWriteDecision,
  throwIfRecordRefused,
} from '../record/record-write-authority.ts'
import { hostedTaskFlowLocalStore } from './task-flow-store-hosted.ts'
import { sqliteTaskFlowLocalStore } from './task-flow-store-sqlite.ts'
import {
  type TaskFlowSqliteWriteResult,
  writeSqliteTaskFlow,
} from './task-flow-store-sqlite-write.ts'
import type { TaskFlowIntentInput } from './task-flow-store-types.ts'

function appliedResult<K extends TaskFlowLiveIntent>(
  intent: K,
  _input: TaskFlowIntentInput<K>,
  applied?: TaskFlowIntentResult<K> | null,
): TaskFlowSqliteWriteResult<K> {
  if (!applied)
    throw new Error(
      `hosted ${intent} task-flow write returned no result; restore record access and retry`,
    )
  return applied
}

export function taskFlowLocalWrite(database: Database) {
  const decision = currentRecordWriteDecision(database)
  throwIfRecordRefused(decision)
  if (decision.verdict === 'hosted')
    return { store: hostedTaskFlowLocalStore(database), write: appliedResult }
  const store = sqliteTaskFlowLocalStore(database)

  function write<K extends TaskFlowLiveIntent>(
    intent: K,
    payload: TaskFlowIntentInput<K>,
    applied?: TaskFlowIntentResult<K> | null,
  ): TaskFlowSqliteWriteResult<K> {
    return writeTransaction(() => {
      if (intent === 'compose') {
        const stage = (payload as TaskFlowIntentInput<'compose'>).stageInsert
        if (stage?.workflowKey && stage.instanceId === '')
          store.retireStageIdentity({
            project: database
              .query<{ name: string }, [string]>('SELECT name FROM project WHERE record_id=?')
              .get(stage.projectId)!.name,
            workflow: stage.workflow,
            mode: stage.mode,
            key: stage.workflowKey,
            exceptRecordId: stage.id,
          })
      }
      return writeSqliteTaskFlow(database, intent, payload, applied) as unknown as {
        readonly then?: undefined
      }
    }, database) as TaskFlowSqliteWriteResult<K>
  }

  return { store, write }
}
