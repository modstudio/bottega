// concern: hosted-task-page
/** Reads a hosted task's decisions, working state and related tasks for the signed-in reader. */

import type { SQL } from 'bun'
import { findHostedTask, lookupHostedTasks } from './hosted-tasks.ts'
import { type TaskIdentity, withHostedTenant } from './hosted-tenant.ts'
import type { RecordClient } from './record-client.ts'
import {
  RELATION_CHILD_LIMIT,
  relationKeys,
  relationsFromRows,
  type TaskRelations,
} from './task-relation-rows.ts'

export async function readHostedTaskState(
  database: SQL,
  identity: TaskIdentity,
  client: Pick<RecordClient, 'contextItems'>,
  key: string,
  spaceId: string,
) {
  const task = await withHostedTenant(database, identity, (tx) => findHostedTask(tx, spaceId, key))
  if (!task) return null
  return { items: await client.contextItems(`task:${task.id}`, spaceId) }
}

export async function readHostedTaskRelations(
  database: SQL,
  identity: TaskIdentity,
  key: string,
  spaceId: string,
): Promise<TaskRelations | null> {
  const read = await withHostedTenant(database, identity, async (tx) => {
    const task = await findHostedTask(tx, spaceId, key)
    if (!task) return null
    const documents = (await tx`
      SELECT title,body FROM hub_task_document
      WHERE space_id=${spaceId}::uuid AND task_id=${task.id}::uuid AND deleted_at IS NULL
      ORDER BY number`) as { title: string; body: string | null }[]
    const children = (await tx`
      SELECT id::text record_id,key,title,status_category FROM hub_task
      WHERE space_id=${spaceId}::uuid AND project_name=${task.project_name}
        AND parent_id=${task.id}::uuid AND deleted_at IS NULL
      ORDER BY key LIMIT ${RELATION_CHILD_LIMIT}`) as Parameters<
      typeof relationsFromRows
    >[0]['children'][number][]
    return { task, documents, children }
  })
  if (!read) return null
  const { task, documents, children } = read
  const { named, wanted } = relationKeys(task, documents)
  // The lookup also returns each named task's parents, which covers this task's own.
  const found = wanted.length
    ? (await lookupHostedTasks(database, { ...identity, spaceId }, task.project_name, wanted)).tasks
    : []
  return relationsFromRows({ task: { ...task, record_id: task.id }, named, found, children })
}
