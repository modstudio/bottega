// concern: hosted-task-page
/** Reads a hosted task's decisions, working state and related tasks for the signed-in reader. */

import { TRPCError } from '@trpc/server'
import type { SQL } from 'bun'
import { missingTaskLine } from '../../shared/task-missing.ts'
import { lookupHostedTasks } from './hosted-tasks.ts'
import { type TaskIdentity, withHostedTenant } from './hosted-tenant.ts'
import type { RecordClient } from './record-client.ts'
import {
  RELATION_CHILD_LIMIT,
  relationKeys,
  relationsFromRows,
  type TaskRelations,
} from './task-relation-rows.ts'

type TaskPageRow = {
  record_id: string
  key: string
  project: string
  title: string | null
  status_category: string | null
  parent_key: string | null
  body: string | null
}

/** The task `key` names, by key or record id, among those the reader may see in the space. */
async function visibleTask(tx: SQL, key: string, spaceId: string): Promise<TaskPageRow> {
  const [task] = (await tx`
    SELECT id::text record_id,key,project_name project,title,status_category,parent_key,body
    FROM hub_task WHERE space_id=${spaceId}::uuid AND (key=${key} OR id::text=${key})
      AND deleted_at IS NULL`) as TaskPageRow[]
  if (!task) throw new TRPCError({ code: 'NOT_FOUND', message: missingTaskLine(key) })
  return task
}

export async function readHostedTaskState(
  database: SQL,
  identity: TaskIdentity,
  client: Pick<RecordClient, 'contextItems'>,
  key: string,
  spaceId: string,
) {
  const task = await withHostedTenant(database, identity, (tx) => visibleTask(tx, key, spaceId))
  return { items: await client.contextItems(`task:${task.record_id}`, spaceId) }
}

export async function readHostedTaskRelations(
  database: SQL,
  identity: TaskIdentity,
  key: string,
  spaceId: string,
): Promise<TaskRelations> {
  const { task, documents, children } = await withHostedTenant(database, identity, async (tx) => {
    const task = await visibleTask(tx, key, spaceId)
    const documents = (await tx`
      SELECT title,body FROM hub_task_document
      WHERE space_id=${spaceId}::uuid AND task_id=${task.record_id}::uuid AND deleted_at IS NULL
      ORDER BY number`) as { title: string; body: string | null }[]
    const children = (await tx`
      SELECT id::text record_id,key,title,status_category FROM hub_task
      WHERE space_id=${spaceId}::uuid AND project_name=${task.project}
        AND parent_id=${task.record_id}::uuid AND deleted_at IS NULL
      ORDER BY key LIMIT ${RELATION_CHILD_LIMIT}`) as Omit<TaskPageRow, 'body' | 'project'>[]
    return { task, documents, children }
  })
  const { named, wanted } = relationKeys(task, documents)
  // The lookup also returns each named task's parents, which covers this task's own.
  const found = wanted.length
    ? (await lookupHostedTasks(database, { ...identity, spaceId }, task.project, wanted)).tasks
    : []
  return relationsFromRows({ task, named, found, children })
}
