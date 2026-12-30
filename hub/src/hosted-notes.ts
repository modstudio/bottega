import type { SQL } from 'bun'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { HOSTED_COMMENT_TABLE } from '../../shared/hosted-hub-tables.ts'
import { maskHostedTableWrite } from '../../shared/hosted-secret-mask.ts'
import { formatNoteLabel } from '../../shared/note-label.ts'
import { bindJsonb } from '../../shared/record/jsonb-sql.ts'
import { newRecordId } from '../../shared/record/schema.ts'
import { MISSING_PROJECT_ID_REMEDY } from '../../shared/record-project-identity.ts'
import { storedHubProjectId } from './hosted-project-identity.ts'
import { hostedTaskReference, taskIdFor } from './hosted-task-reference.ts'
import {
  confirmCount,
  createHostedTaskInTransaction,
  type HostedComment,
  type HostedTask,
  mirrorCollisionDecision,
} from './hosted-tasks.ts'
import { type TaskIdentity, withHostedTenant } from './hosted-tenant.ts'
import { projectHasRemoteTracker } from './hosted-write-mode.ts'
import { hostedNoteIdentityByNumber } from './identity/hosted-identity.ts'
import { nextNoteNumber } from './note-number.ts'
import {
  type NotePromotionAnchor,
  notePromotionBody,
  notePromotionDescription,
  requiredPromotionTitle,
} from './note-promotion-body.ts'

export type HostedNote = {
  id: string
  number: number
  project: string
  project_name: string
  projectId?: string | null
  text: string
  area: string | null
  anchors: string
  sightings: number
  created_at: string
  last_seen_at: string
  stale_at: string | null
  stale_reason: string | null
  promoted_task: string | null
  promoted_task_id?: string | null
  updated_at: string
  deleted_at: string | null
  author_user_id?: string | null
  hidden_at?: string | null
  hidden_by_user_id?: string | null
  hidden_reason?: string | null
  revision?: number | string
}
export type HostedAcknowledgement = {
  id: string
  note_id: string
  project_name: string
  projectId?: string | null
  session_id: string
  acknowledged_at: string
  sightings: number
  created_at: string
  updated_at: string
  deleted_at: string | null
}
export type PromoteNoteInput =
  | { task?: undefined; title: string; passedRefusals?: string[] }
  | { task: string; title?: undefined }

export const hostedNotePullSerializers = {
  hub_note: (row: HostedNote) => row,
  hub_note_acknowledgement: (row: HostedAcknowledgement) => row,
} as const

const rows = <T>(value: unknown) => value as T[]

export async function getHostedNote(url: SQL, identity: TaskIdentity, recordId: string) {
  return withHostedTenant(
    url,
    identity,
    async (tx) =>
      rows<HostedNote>(
        await tx`SELECT hub_note.*,number::int number,revision::int revision FROM hub_note
    WHERE space_id=${identity.spaceId}::uuid AND id=${recordId}::uuid AND deleted_at IS NULL`,
      )[0] ?? null,
  )
}

async function lockNoteNumbers(tx: SQL, projectId: string) {
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${projectId}:note`}, 0))`
}

export function noteMirrorCollision(
  incoming: { id: string; number: number; project: string; spaceId: string },
  existingById: { id: string; number: number; project: string; spaceId: string } | null,
  existingByNumber: { id: string; spaceId: string } | null,
) {
  const decision = mirrorCollisionDecision(
    {
      id: incoming.id,
      spaceId: incoming.spaceId,
      naturalKey: `${incoming.project}#${incoming.number}`,
    },
    existingById
      ? {
          id: existingById.id,
          spaceId: existingById.spaceId,
          naturalKey: `${existingById.project}#${existingById.number}`,
        }
      : null,
    {
      sameRow: 'update',
      naturalKey: {
        holder: existingByNumber
          ? {
              id: existingByNumber.id,
              spaceId: existingByNumber.spaceId,
              naturalKey: `${incoming.project}#${incoming.number}`,
            }
          : null,
      },
    },
  )
  return decision.action === 'refuse'
    ? {
        action: 'refuse' as const,
        reason: `${decision.reason}; inspect with ${PLATFORM_SLUG} note list`,
      }
    : decision
}

export async function createHostedNote(
  url: SQL,
  identity: TaskIdentity,
  input: {
    project: string
    projectId?: string | null
    text: string
    area?: string | null
    anchor: string
    sameAs?: string
  },
) {
  return withHostedTenant(url, identity, async (tx) => {
    const masked = maskHostedTableWrite('hub_note', {
      text: input.text,
      area: input.area,
      anchors: [JSON.parse(input.anchor)],
    })
    if (!input.projectId)
      throw new Error(
        `project-scoped hosted note write is missing projectId; ${MISSING_PROJECT_ID_REMEDY}`,
      )
    if (input.sameAs) {
      const current = rows<HostedNote>(
        await tx`SELECT hub_note.*,project_id::text AS "projectId",number::int number,revision::int revision
        FROM hub_note WHERE space_id=${identity.spaceId}::uuid
        AND id=${input.sameAs}::uuid AND deleted_at IS NULL FOR UPDATE`,
      )[0]
      if (!current) return null
      if (current.projectId !== input.projectId)
        throw new Error('the matching note belongs to another project')
      const anchors = JSON.stringify(
        maskHostedTableWrite('hub_note', {
          anchors: [...JSON.parse(current.anchors), JSON.parse(input.anchor)],
        }).anchors,
      )
      return rows<HostedNote>(
        await tx`UPDATE hub_note SET anchors=${anchors},sightings=sightings+1,
        last_seen_at=now(),stale_at=NULL,stale_reason=NULL,updated_at=now()
        WHERE space_id=${identity.spaceId}::uuid AND project_id=${input.projectId}::uuid
        AND id=${input.sameAs}::uuid RETURNING *,number::int number,revision::int revision`,
      )[0]!
    }
    const project = rows<{ id: string }>(
      await tx`SELECT id FROM project
      WHERE space_id=${identity.spaceId}::uuid AND id=${input.projectId}::uuid`,
    )[0]
    if (!project) throw new Error(`unknown project '${input.project}'`)
    await lockNoteNumbers(tx, project.id)
    const maxima = rows<{ highest: string; next: string }>(
      await tx`SELECT
      COALESCE((SELECT max(number) FROM hub_note WHERE space_id=${identity.spaceId}::uuid
        AND project_name=${input.project}),0)::text highest,
      COALESCE((SELECT next FROM seq WHERE space_id=${identity.spaceId}::uuid
        AND project_id=${project.id}::uuid AND name='note'),1)::text next`,
    )[0]!
    const number = nextNoteNumber(BigInt(maxima.highest), BigInt(maxima.next))
    await tx`INSERT INTO seq(id,space_id,project_id,name,next) VALUES
      (${newRecordId()}::uuid,${identity.spaceId}::uuid,${project.id}::uuid,'note',${number + 1n})
      ON CONFLICT(space_id,project_id,name) DO UPDATE SET next=GREATEST(seq.next,excluded.next)`
    return rows<HostedNote>(
      await tx`INSERT INTO hub_note
      (id,space_id,project_name,project_id,author_user_id,number,project,text,area,anchors,sightings,created_at,last_seen_at,updated_at)
      VALUES (${newRecordId()}::uuid,${identity.spaceId}::uuid,${input.project},${project.id}::uuid,${identity.userId}::uuid,${number},${input.project},
      ${masked.text},${masked.area ?? null},${bindJsonb(tx, masked.anchors)},1,now(),now(),now()) RETURNING *,number::int number,revision::int revision`,
    )[0]!
  })
}

export async function promoteHostedNote(
  url: SQL,
  identity: TaskIdentity,
  recordId: string,
  input: PromoteNoteInput,
  createTask = createHostedTaskInTransaction,
): Promise<{ note: HostedNote; task: HostedTask | null; comment: HostedComment | null } | null> {
  return withHostedTenant(url, identity, async (tx) => {
    const note = rows<HostedNote>(
      await tx`SELECT hub_note.*,project_id::text AS "projectId",number::int number,revision::int revision FROM hub_note WHERE space_id=${identity.spaceId}::uuid
      AND id=${recordId}::uuid AND deleted_at IS NULL FOR UPDATE`,
    )[0]
    if (!note) return null
    if (!note.projectId) throw new Error('project-scoped hosted note is missing projectId')
    const noteProjectId = note.projectId
    if (note.promoted_task)
      throw new Error(
        `note ${note.project}#${note.number} is already promoted to ${note.promoted_task}`,
      )
    let promotionProject:
      | { key_prefixes: string[]; tracker: { protocol?: string } | null }
      | undefined
    if (input.task !== undefined) {
      promotionProject = rows<{
        key_prefixes: string[]
        tracker: { protocol?: string } | null
      }>(
        await tx`SELECT key_prefixes,tracker FROM project
        WHERE space_id=${identity.spaceId}::uuid AND id=${noteProjectId}::uuid`,
      )[0]
      validateHostedPromotionTaskKey(input.task, note.project, promotionProject)
    }
    const anchors = JSON.parse(note.anchors) as NotePromotionAnchor[]
    const body = notePromotionBody(
      formatNoteLabel(note.project, note.number),
      note.text,
      note.sightings,
      anchors,
    )
    const selected = await selectPromotionTask(
      input.task,
      async (key) =>
        rows<HostedTask>(
          await tx`SELECT * FROM hub_task WHERE space_id=${identity.spaceId}::uuid AND project_id=${noteProjectId}::uuid
          AND key=${key} AND source='local' AND deleted_at IS NULL`,
        )[0] ?? null,
      () => {
        return createTask(tx, identity, {
          project: note.project,
          projectId: noteProjectId,
          title: requiredPromotionTitle(input.title),
          body: notePromotionDescription(
            formatNoteLabel(note.project, note.number),
            note.text,
            note.sightings,
            anchors,
          ),
        })
      },
      input.task !== undefined && !projectHasRemoteTracker(promotionProject?.tracker),
      note.project,
    )
    const { task } = selected
    let comment: HostedComment | null = null
    if (input.task !== undefined && task && !projectHasRemoteTracker(promotionProject?.tracker)) {
      const maskedComment = maskHostedTableWrite(HOSTED_COMMENT_TABLE, { body })
      comment = rows<HostedComment>(
        await tx`INSERT INTO hub_task_comment
          (id,space_id,project_name,project_id,task_key,task_id,body,actor_user_id,created_at,updated_at)
          VALUES (${newRecordId()}::uuid,${identity.spaceId}::uuid,${note.project},${noteProjectId}::uuid,
          ${task.key},${task.id}::uuid,${maskedComment.body},${identity.userId}::uuid,now(),now())
          RETURNING *,task_id::text task_id`,
      )[0]!
      const taskTouch = maskHostedTableWrite('hub_task', {
        updated_at: comment.updated_at,
        last_seen: comment.updated_at,
      })
      await tx`UPDATE hub_task
        SET updated_at=GREATEST(updated_at,${taskTouch.updated_at}::timestamptz),
          last_seen=GREATEST(last_seen,${taskTouch.last_seen}::timestamptz)
        WHERE space_id=${identity.spaceId}::uuid AND id=${task.id}::uuid`
    }
    const promoted = rows<HostedNote>(
      await tx`UPDATE hub_note SET promoted_task=${selected.key},promoted_task_id=${task?.id ?? null}::uuid,last_seen_at=now(),updated_at=now()
      WHERE space_id=${identity.spaceId}::uuid AND id=${recordId}::uuid RETURNING *,number::int number,revision::int revision`,
    )[0]!
    return { note: promoted, task, comment }
  })
}

export function validateHostedPromotionTaskKey(
  key: string,
  projectName: string,
  project:
    | { key_prefixes: readonly string[]; tracker: { protocol?: string } | null | undefined }
    | undefined,
): void {
  if (!project)
    throw new Error(
      `project '${projectName}' was not found; run \`${PLATFORM_SLUG} task list --project ${projectName}\``,
    )
  const prefix = key.split('-', 1)[0]?.toUpperCase()
  const prefixes = project.key_prefixes.map((candidate) => candidate.toUpperCase())
  if (!prefix || !prefixes.includes(prefix))
    throw new Error(
      `task key '${key}' has the wrong prefix for project ${projectName}; expected: ${project.key_prefixes.join(', ')}`,
    )
}

export async function selectPromotionTask(
  existingKey: string | undefined,
  find: (key: string) => Promise<HostedTask | null>,
  mint: () => Promise<HostedTask>,
  requireExisting = false,
  project = '',
): Promise<{ key: string; task: HostedTask | null }> {
  if (existingKey) {
    const task = await find(existingKey)
    if (requireExisting && task?.source !== 'local')
      throw new Error(
        `no local task ${existingKey.toUpperCase()} in project ${project}; run \`${PLATFORM_SLUG} task list --project ${project}\``,
      )
    return { key: existingKey.toUpperCase(), task }
  }
  const task = await mint()
  return { key: task.key, task }
}

export async function reapHostedNotes(
  url: SQL,
  identity: TaskIdentity,
  input: {
    stale: Array<{ recordId: string; reason: string; at: string }>
    annotated: Array<{ recordId: string; reason: string | null }>
    restored: Array<{ recordId: string; reason: string | null }>
    deleted: string[]
    confirmation: number
    cutoff: string
  },
) {
  return withHostedTenant(url, identity, async (tx) => {
    const staleIds: string[] = []
    const annotatedIds: string[] = []
    const restoredIds: string[] = []
    for (const row of input.stale) {
      const masked = maskHostedTableWrite('hub_note', { stale_reason: row.reason })
      const updated = rows<{ id: string }>(
        await tx`UPDATE hub_note SET stale_at=${row.at}::timestamptz,
      stale_reason=${masked.stale_reason},updated_at=now() WHERE space_id=${identity.spaceId}::uuid AND id=${row.recordId}::uuid
      AND stale_at IS NULL AND deleted_at IS NULL RETURNING id`,
      )
      staleIds.push(...updated.map((item) => item.id))
    }
    for (const row of input.annotated) {
      const masked = maskHostedTableWrite('hub_note', { stale_reason: row.reason })
      const updated = rows<{ id: string }>(
        await tx`UPDATE hub_note SET stale_reason=${masked.stale_reason},updated_at=now()
      WHERE space_id=${identity.spaceId}::uuid AND id=${row.recordId}::uuid
      AND stale_at IS NULL AND deleted_at IS NULL RETURNING id`,
      )
      annotatedIds.push(...updated.map((item) => item.id))
    }
    for (const row of input.restored) {
      const masked = maskHostedTableWrite('hub_note', { stale_reason: row.reason })
      const updated = rows<{ id: string }>(
        await tx`UPDATE hub_note SET stale_at=NULL,stale_reason=${masked.stale_reason},updated_at=now()
      WHERE space_id=${identity.spaceId}::uuid AND id=${row.recordId}::uuid
      AND COALESCE(stale_reason, '') NOT LIKE 'dropped:%' AND deleted_at IS NULL RETURNING id`,
      )
      restoredIds.push(...updated.map((item) => item.id))
    }
    const reapable = input.deleted.length
      ? rows<{ id: string }>(
          await tx`SELECT id FROM hub_note WHERE space_id=${identity.spaceId}::uuid
          AND id IN ${tx(input.deleted)} AND deleted_at IS NULL
          AND stale_at IS NOT NULL AND sightings=1 AND promoted_task IS NULL
          AND last_seen_at <= ${input.cutoff}::timestamptz FOR UPDATE`,
        )
      : []
    if (reapable.length < input.deleted.length)
      throw new Error('local cache is behind the record; the next maintenance pass will recompute')
    const found = input.deleted.length
      ? rows<{ id: string }>(
          await tx`SELECT note.id FROM hub_note note WHERE note.space_id=${identity.spaceId}::uuid
          AND note.id IN ${tx(input.deleted)} AND note.deleted_at IS NULL
          AND note.stale_at IS NOT NULL AND note.sightings=1 AND note.promoted_task IS NULL
          AND note.last_seen_at <= ${input.cutoff}::timestamptz
          AND (note.stale_reason LIKE 'dropped:%' OR EXISTS (
            SELECT 1 FROM hub_note_acknowledgement acknowledgement
            WHERE acknowledgement.space_id=note.space_id AND acknowledgement.note_id=note.id
              AND acknowledgement.deleted_at IS NULL AND NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements(note.anchors::jsonb) anchor
                WHERE anchor->>'session_id'=acknowledgement.session_id
              )
          )) FOR UPDATE`,
        )
      : []
    confirmCount(input.deleted.length, input.confirmation, 'bulk-only')
    if (found.length)
      await tx`UPDATE hub_note SET deleted_at=now(),updated_at=now() WHERE space_id=${identity.spaceId}::uuid
      AND id IN ${tx(found.map((row) => row.id))}`
    if (found.length)
      await tx`UPDATE hub_note_acknowledgement a SET deleted_at=now(),updated_at=now()
        FROM hub_note n WHERE a.space_id=${identity.spaceId}::uuid AND n.space_id=a.space_id
        AND n.id=a.note_id AND n.id IN ${tx(found.map((row) => row.id))} AND a.deleted_at IS NULL`
    return {
      marked: staleIds.length,
      annotated: annotatedIds.length,
      restored: restoredIds.length,
      deleted: found.length,
      staleIds,
      annotatedIds,
      restoredIds,
      deletedIds: found.map((row) => row.id),
    }
  })
}

async function mirrorOneHostedNote(tx: SQL, identity: TaskIdentity, row: HostedNote) {
  row = maskHostedTableWrite('hub_note', row)
  const projectId = await storedHubProjectId(tx, identity.spaceId, {
    projectId: row.projectId,
    projectName: row.project_name,
  })
  if (!projectId) throw new Error('project-scoped hosted note is missing projectId')
  await lockNoteNumbers(tx, projectId)
  const promotedReference = hostedTaskReference('hub_note', row)
  const promotedTaskId = promotedReference.key
    ? await taskIdFor(tx, identity.spaceId, promotedReference.key, promotedReference.id)
    : null
  const existingByNumber = await hostedNoteIdentityByNumber(
    tx,
    identity.spaceId,
    projectId,
    row.number,
  )
  const existingById = rows<{ id: string; number: number; project_name: string; space_id: string }>(
    await tx`SELECT id, number::int number, project_name, space_id FROM hub_note WHERE id=${row.id}::uuid FOR UPDATE`,
  )[0]
  const collision = noteMirrorCollision(
    { id: row.id, number: row.number, project: row.project_name, spaceId: identity.spaceId },
    existingById
      ? {
          id: existingById.id,
          number: Number(existingById.number),
          project: existingById.project_name,
          spaceId: existingById.space_id,
        }
      : null,
    existingByNumber ? { id: existingByNumber.id, spaceId: existingByNumber.space_id } : null,
  )
  if (collision.action === 'refuse') throw new Error(collision.reason)
  const written =
    collision.action === 'insert'
      ? rows<{ number: number; id: string }>(
          await tx`INSERT INTO hub_note
      (id,space_id,project_name,project_id,author_user_id,number,project,text,area,anchors,sightings,created_at,last_seen_at,
       stale_at,stale_reason,promoted_task,promoted_task_id,updated_at,deleted_at)
      VALUES (${row.id}::uuid,${identity.spaceId}::uuid,${row.project_name},
       ${await storedHubProjectId(tx, identity.spaceId, { projectId: row.projectId, projectName: row.project_name })}::uuid,
       ${identity.userId}::uuid,${row.number},${row.project},
       ${row.text},${row.area},${row.anchors},${row.sightings},${row.created_at}::timestamptz,
       ${row.last_seen_at}::timestamptz,${row.stale_at}::timestamptz,${row.stale_reason},${row.promoted_task},${promotedTaskId}::uuid,
       ${row.updated_at}::timestamptz,${row.deleted_at}::timestamptz)
      ON CONFLICT (id) DO NOTHING
      RETURNING number::int number,id`,
        )[0]
      : rows<{ number: number; id: string }>(
          await tx`UPDATE hub_note SET project_name=${row.project_name},
       project_id=${await storedHubProjectId(tx, identity.spaceId, { projectId: row.projectId, projectName: row.project_name })}::uuid,
       project=${row.project},
       text=${row.text},area=${row.area},anchors=${row.anchors},sightings=${row.sightings},
       created_at=${row.created_at}::timestamptz,last_seen_at=${row.last_seen_at}::timestamptz,
       stale_at=${row.stale_at}::timestamptz,stale_reason=${row.stale_reason},promoted_task=${row.promoted_task},
       promoted_task_id=${promotedTaskId}::uuid,updated_at=${row.updated_at}::timestamptz,
       deleted_at=${row.deleted_at}::timestamptz
       WHERE space_id=${identity.spaceId}::uuid AND id=${row.id}::uuid
       RETURNING number::int number,id`,
        )[0]
  if (!written) {
    if (collision.action === 'insert') return null
    throw new Error(`hosted note ${row.number} mirror wrote nothing`)
  }
  const project = rows<{ id: string }>(
    await tx`SELECT id FROM project WHERE space_id=${identity.spaceId}::uuid AND id=${projectId}::uuid`,
  )[0]
  if (project)
    await tx`INSERT INTO seq(id,space_id,project_id,name,next) VALUES
      (${newRecordId()}::uuid,${identity.spaceId}::uuid,${project.id}::uuid,'note',${row.number + 1})
      ON CONFLICT(space_id,project_id,name) DO UPDATE SET next=GREATEST(seq.next,excluded.next)`
  return written
}

export async function mirrorHostedNotes(
  url: SQL,
  identity: TaskIdentity,
  body: {
    notes: HostedNote[]
    acknowledgements?: HostedAcknowledgement[]
    raiseProjects?: Array<{ project: string; projectId?: string | null; next: number }>
  },
) {
  if (body.notes.length + (body.acknowledgements?.length ?? 0) > 500)
    throw new Error('mirror accepts at most 500 rows')
  return withHostedTenant(url, identity, async (tx) => {
    const noteIds: Array<{ number: number; id: string }> = []
    const skippedHidden: string[] = []
    for (const row of body.notes) {
      const written = await mirrorOneHostedNote(tx, identity, row)
      if (written) noteIds.push(written)
      else skippedHidden.push(row.id)
    }
    let acknowledgementCount = 0
    for (const row of body.acknowledgements ?? []) {
      const parent = rows<{ project_id: string }>(
        await tx`SELECT project_id FROM hub_note WHERE id=${row.note_id}::uuid`,
      )[0]
      if (!parent) {
        skippedHidden.push(row.id)
        continue
      }
      await tx`INSERT INTO hub_note_acknowledgement
      (id,space_id,project_name,project_id,note_id,session_id,acknowledged_at,sightings,created_at,updated_at,deleted_at)
      VALUES (${row.id}::uuid,${identity.spaceId}::uuid,${row.project_name},
       ${parent.project_id}::uuid,
       ${row.note_id}::uuid,
       ${row.session_id},${row.acknowledged_at}::timestamptz,${row.sightings},${row.created_at}::timestamptz,
       ${row.updated_at}::timestamptz,${row.deleted_at}::timestamptz)
      ON CONFLICT(space_id,note_id,session_id) DO UPDATE SET project_name=excluded.project_name,
       project_id=excluded.project_id,acknowledged_at=excluded.acknowledged_at,
       sightings=excluded.sightings,updated_at=excluded.updated_at,deleted_at=excluded.deleted_at`
      acknowledgementCount += 1
    }
    for (const item of body.raiseProjects ?? []) {
      if (!item.projectId)
        throw new Error(
          `project-scoped hosted note counter write is missing projectId; ${MISSING_PROJECT_ID_REMEDY}`,
        )
      const project = rows<{ id: string }>(
        await tx`SELECT id FROM project WHERE space_id=${identity.spaceId}::uuid AND id=${item.projectId}::uuid`,
      )[0]
      if (project) {
        await lockNoteNumbers(tx, project.id)
        const highest = rows<{ next: string }>(
          await tx`SELECT (COALESCE(max(number),0)+1)::text next FROM hub_note
            WHERE space_id=${identity.spaceId}::uuid AND project_id=${item.projectId}::uuid`,
        )[0]!.next
        await tx`INSERT INTO seq(id,space_id,project_id,name,next) VALUES
        (${newRecordId()}::uuid,${identity.spaceId}::uuid,${project.id}::uuid,'note',${BigInt(highest) > BigInt(item.next) ? BigInt(highest) : BigInt(item.next)})
        ON CONFLICT(space_id,project_id,name) DO UPDATE SET next=GREATEST(seq.next,excluded.next)`
      }
    }
    return {
      upserted: noteIds.length + acknowledgementCount,
      noteIds,
      skippedHidden,
    }
  })
}

export async function hostedNoteCounts(url: SQL, identity: TaskIdentity) {
  return withHostedTenant(url, identity, async (tx) => ({
    note: Number(
      rows<{ count: number }>(
        await tx`SELECT count(*)::int count FROM hub_note
      WHERE space_id=${identity.spaceId}::uuid AND deleted_at IS NULL`,
      )[0]!.count,
    ),
    note_acknowledgement: Number(
      rows<{ count: number }>(
        await tx`SELECT count(*)::int count FROM hub_note_acknowledgement
      WHERE space_id=${identity.spaceId}::uuid AND deleted_at IS NULL`,
      )[0]!.count,
    ),
  }))
}
