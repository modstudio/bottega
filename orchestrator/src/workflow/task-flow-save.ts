// concern: workflow write sequencing
import type { Database } from 'bun:sqlite'
import { writeTransaction } from '../database/db.ts'
import type { RecordTaskFlowClient } from '../record/record-api-client-task-flow.ts'
import { writeHostedTaskFlow } from '../record/record-task-flow-write-client.ts'
import type {
  TaskFlowIntentResult,
  TaskFlowLiveIntent,
} from '../record/record-task-flow-write-contract.ts'
import type { TaskFlowWriteTarget } from '../record/record-task-flow-write-target.ts'
import type { SynchronousResult } from '../synchronous-result.ts'
import { taskFlowLocalWrite } from './task-flow-local-write.ts'
import type { TaskFlowLocalStore } from './task-flow-store.ts'
import type { TaskFlowIntentInput } from './task-flow-store-types.ts'

type SaveContext = {
  target: TaskFlowWriteTarget
  client?: RecordTaskFlowClient
  database: Database
  between?: () => void | Promise<unknown>
}

type SaveHooks<Hosted, Applied, Result> = {
  settled?: (hosted: Hosted) => Result | undefined
  before?: (store: TaskFlowLocalStore, hosted: Hosted) => SynchronousResult
  after?: (store: TaskFlowLocalStore, result: Applied, hosted: Hosted) => Result
}

type Hosted<K extends TaskFlowLiveIntent> = TaskFlowIntentResult<K> | null
type Local<K extends TaskFlowLiveIntent> = TaskFlowIntentResult<K>
type SingleOptions<K extends TaskFlowLiveIntent, R> = SaveContext &
  SaveHooks<Hosted<K>, Local<K>, R>
type BatchOptions<K extends TaskFlowLiveIntent, R> = SaveContext &
  SaveHooks<Hosted<K>[], Local<K>[], R>
type WithAfter<Options extends { after?: unknown }> = Options & Required<Pick<Options, 'after'>>

export function saveTaskFlow<K extends TaskFlowLiveIntent, R extends SynchronousResult>(
  intent: K,
  payload: TaskFlowIntentInput<K>,
  options: WithAfter<SingleOptions<K, R>>,
): Promise<R>
export function saveTaskFlow<K extends TaskFlowLiveIntent, R extends SynchronousResult = never>(
  intent: K,
  payload: TaskFlowIntentInput<K>,
  options: SingleOptions<K, R>,
): Promise<Local<K> | R>
export function saveTaskFlow<K extends TaskFlowLiveIntent, R extends SynchronousResult>(
  intent: K,
  payload: Iterable<TaskFlowIntentInput<K>>,
  options: WithAfter<BatchOptions<K, R>>,
): Promise<R>
export function saveTaskFlow<K extends TaskFlowLiveIntent, R extends SynchronousResult = never>(
  intent: K,
  payload: Iterable<TaskFlowIntentInput<K>>,
  options: BatchOptions<K, R>,
): Promise<Local<K>[] | R>
export async function saveTaskFlow<K extends TaskFlowLiveIntent, R extends SynchronousResult>(
  intent: K,
  payload: TaskFlowIntentInput<K> | Iterable<TaskFlowIntentInput<K>>,
  options: SingleOptions<K, R> | BatchOptions<K, R>,
): Promise<Local<K> | Local<K>[] | R> {
  if (Symbol.iterator in payload)
    return savePayloads(intent, payload, options as BatchOptions<K, R>, (values) => values, true)
  return savePayloads(
    intent,
    [payload],
    options as SingleOptions<K, R>,
    (values) => values[0]!,
    false,
  )
}

async function savePayloads<
  K extends TaskFlowLiveIntent,
  R extends SynchronousResult,
  Batch extends boolean,
>(
  intent: K,
  payloads: Iterable<TaskFlowIntentInput<K>>,
  options: SaveContext &
    SaveHooks<
      Batch extends true ? Hosted<K>[] : Hosted<K>,
      Batch extends true ? Local<K>[] : Local<K>,
      R
    >,
  shape: <T>(values: T[]) => Batch extends true ? T[] : T,
  batch: Batch,
): Promise<R | (Batch extends true ? Local<K>[] : Local<K>)> {
  const { target, client, database, between, settled, before, after } = options
  const writes: Array<{ input: TaskFlowIntentInput<K>; hosted: Hosted<K> }> = []
  for (const input of payloads) {
    writes.push({ input, hosted: await writeHostedTaskFlow(intent, input, target, client) })
  }
  const hosted = shape(writes.map((write) => write.hosted))
  const settledResult = settled?.(hosted)
  if (settledResult !== undefined) return settledResult
  if (between) await between()
  const batchWriter = batch ? taskFlowLocalWrite(database) : undefined
  return writeTransaction(() => {
    const { store, write } = batchWriter ?? taskFlowLocalWrite(database)
    before?.(store, hosted)
    const result = shape(writes.map(({ input, hosted }) => write(intent, input, hosted)))
    return { value: after ? after(store, result, hosted) : result }
  }, database).value
}

export function checkLocalAdvance(
  database: Database,
  payload: TaskFlowIntentInput<'advance'>,
): void {
  database.exec('SAVEPOINT self_ruling_preflight')
  try {
    taskFlowLocalWrite(database).write('advance', payload, null)
  } finally {
    database.exec('ROLLBACK TO self_ruling_preflight; RELEASE self_ruling_preflight')
  }
}
