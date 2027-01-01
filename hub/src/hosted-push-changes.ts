import type { SQL } from 'bun'
import {
  HOSTED_COMMENT_TABLE,
  HOSTED_DAY_TABLE,
  HOSTED_DOCUMENT_TABLE,
  HOSTED_INTERVAL_TABLE,
  HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE,
  HOSTED_NOTE_TABLE,
  HOSTED_STATUS_EVENT_TABLE,
  HOSTED_TASK_TABLE,
} from '../../shared/hosted-hub-tables.ts'
import { maskHostedTableWrite } from '../../shared/hosted-secret-mask.ts'
import { bindJsonb } from '../../shared/record/jsonb-sql.ts'
import { sameRecordInstant } from '../../shared/record-timestamp.ts'
import { DELETED_ON_HOSTED_RECORD_REASON } from './hosted-delete.ts'
import {
  applyDayChangeInTransaction,
  applyIntervalChangeInTransaction,
  DayIdentityConflictError,
} from './hosted-evidence.ts'
import { storedHubProjectId } from './hosted-project-identity.ts'
import {
  fieldConflict,
  HostedChangeIdMismatchError,
  HostedPreconditionRequiredError,
  HostedRevisionConflictError,
  preconditionRequired,
  revisionConflict,
} from './hosted-push-conflict.ts'
import {
  changeFingerprint,
  decideDocumentUpsert,
  decideNoteAcknowledgementUpsert,
  decideNoteUpsert,
  decidePushGuards,
  decideTaskUpsert,
  insertsOnlyIfAbsent,
} from './hosted-push-decision.ts'
import {
  judgePushedComment,
  judgePushedDocument,
  judgePushedTask,
  type ParentTask,
} from './hosted-push-shape.ts'
import { keepHostedPreviousVersion } from './hosted-task-document-revision.ts'
import { taskIdFor } from './hosted-task-reference.ts'
import {
  mirrorCommentRow,
  mirrorDocumentRow,
  mirrorStatusEventRow,
  mirrorTaskRow,
} from './hosted-tasks.ts'
import { type TaskIdentity, withHostedTenant } from './hosted-tenant.ts'
import { hostedShapeReason } from './hosted-write-shape.ts'
import type {
  HostedPushChange,
  HostedPushOutcome,
  ParsedHostedPushChange,
  PushableHubChangeTable,
  PushedComment,
  PushedDocument,
  PushedNote,
  PushedNoteAcknowledgement,
  PushedStatusEvent,
  PushedTask,
} from './push-contract.ts'
import { orderHostedPushChanges } from './push-order.ts'
import { keepsPreviousVersion } from './task-document-revision.ts'

type PushDeclaration = {
  apply(
    tx: SQL,
    identity: TaskIdentity,
    input: ParsedHostedPushChange,
    appliedIndex: number,
  ): Promise<Extract<HostedPushOutcome, { status: 'applied' | 'duplicate' }>>
}

function assertPushGuards(
  input: ParsedHostedPushChange,
  current: (object & { revision?: number; version?: string }) | undefined,
  appliedIndex: number,
): void {
  const decision = decidePushGuards(input, current)
  if (decision.kind === 'precondition-required')
    throw preconditionRequired({
      table: input.table,
      id: input.id,
      key: decision.key,
      appliedIndex,
    })
  if (decision.kind === 'revision-conflict')
    throw revisionConflict({
      table: input.table,
      id: input.id,
      expected: decision.expected,
      current: decision.current,
      key: decision.key,
      appliedIndex,
    })
  if (decision.kind === 'field-conflict')
    throw fieldConflict({
      table: input.table,
      id: input.id,
      key: decision.key,
      field: decision.field,
      currentValue: decision.currentValue,
      currentRevision: decision.currentRevision,
      appliedIndex,
    })
}

type StoredAppliedChange = {
  fingerprint: string
  outcome: HostedPushOutcome
}

async function replayedOutcome(
  tx: SQL,
  identity: TaskIdentity,
  input: ParsedHostedPushChange,
  fingerprint: string,
  appliedIndex: number,
): Promise<HostedPushOutcome | null> {
  if (!input.change_id) return null
  const rows = (await tx`SELECT result FROM hub_applied_change
    WHERE change_id=${input.change_id}::uuid AND space_id=${identity.spaceId}::uuid`) as Array<{
    result: StoredAppliedChange | string
  }>
  if (!rows[0]) return null
  const stored =
    typeof rows[0].result === 'string'
      ? (JSON.parse(rows[0].result) as StoredAppliedChange)
      : rows[0].result
  if (stored.fingerprint !== fingerprint)
    throw new HostedChangeIdMismatchError(input.table, input.id, input.change_id, appliedIndex)
  return stored.outcome
}

async function rememberOutcome(
  tx: SQL,
  identity: TaskIdentity,
  input: ParsedHostedPushChange,
  fingerprint: string,
  outcome: HostedPushOutcome,
  appliedIndex: number,
): Promise<void> {
  if (!input.change_id) return
  const inserted = (await tx`INSERT INTO hub_applied_change (change_id,space_id,result,applied_at)
    VALUES (${input.change_id}::uuid,${identity.spaceId}::uuid,
      ${bindJsonb(tx, { fingerprint, outcome })},now())
    ON CONFLICT (change_id) DO NOTHING
    RETURNING change_id`) as Array<{ change_id: string }>
  if (!inserted[0])
    throw new HostedChangeIdMismatchError(input.table, input.id, input.change_id, appliedIndex)
}

async function requireLiveChildTask(
  tx: SQL,
  identity: TaskIdentity,
  row: PushedComment | PushedDocument,
): Promise<ParentTask> {
  const found = row.task_id
    ? ((await tx`SELECT id,deleted_at,status_category,body FROM hub_task WHERE space_id=${identity.spaceId}::uuid
        AND id=${row.task_id}::uuid AND key=${row.task_key} AND project_name=${row.project_name}`) as Array<
        ParentTask & { id: string; deleted_at: string | null }
      >)
    : []
  if (found[0]?.deleted_at) throw new Error(DELETED_ON_HOSTED_RECORD_REASON)
  if (!found[0])
    throw new Error(
      `no live hosted task matches task_id ${row.task_id ?? 'null'}, key ${row.task_key}, and project ${row.project_name}`,
    )
  return found[0]
}

/** The task's stored typed documents, at most one for each role. */
async function typedDocuments(tx: SQL, identity: TaskIdentity, taskId: string) {
  return (await tx`SELECT id::text id,number::int number,role FROM hub_task_document
    WHERE space_id=${identity.spaceId}::uuid AND task_id=${taskId}::uuid
      AND role IS NOT NULL AND deleted_at IS NULL`) as Array<{
    id: string
    number: number
    role: string
  }>
}

async function applyTaskPatch(
  tx: SQL,
  identity: TaskIdentity,
  id: string,
  values: Partial<PushedTask>,
  resolveParent?: { key: string | null; preferred: string | null },
) {
  values = maskHostedTableWrite('hub_task', values)
  const has = (field: keyof PushedTask) => Object.hasOwn(values, field)
  const parentId = resolveParent
    ? await taskIdFor(tx, identity.spaceId, resolveParent.key, resolveParent.preferred)
    : null
  await tx`UPDATE hub_task SET
    title=CASE WHEN ${has('title')} THEN ${values.title ?? null} ELSE title END,
    status=CASE WHEN ${has('status')} THEN ${values.status ?? null} ELSE status END,
    status_category=CASE WHEN ${has('status_category')} THEN ${values.status_category ?? null} ELSE status_category END,
    retired_reason=CASE WHEN ${has('retired_reason')} THEN ${values.retired_reason ?? null} ELSE retired_reason END,
    parent_key=CASE WHEN ${has('parent_key')} THEN ${values.parent_key ?? null} ELSE parent_key END,
    parent_id=CASE WHEN ${Boolean(resolveParent)} THEN ${parentId}::uuid ELSE parent_id END,
    body=CASE WHEN ${has('body')} THEN ${values.body ?? null} ELSE body END,
    assignee=CASE WHEN ${has('assignee')} THEN ${values.assignee ?? null} ELSE assignee END,
    opened_at=CASE WHEN ${has('opened_at')} THEN ${values.opened_at ?? null}::timestamptz ELSE opened_at END,
    closed_at=CASE WHEN ${has('closed_at')} THEN ${values.closed_at ?? null}::timestamptz ELSE closed_at END,
    updated_at=${values.updated_at!}::timestamptz,last_seen=${values.last_seen!}::timestamptz
    WHERE id=${id}::uuid AND space_id=${identity.spaceId}::uuid`
}

type StoredCommentPushRow = PushedComment & { actor_user_id: string | null }
export type HostedCommentPushDecision =
  | { kind: 'apply' }
  | { kind: 'duplicate' }
  | { kind: 'reject'; reason: string }

const commentPushMatches = (stored: StoredCommentPushRow, pushed: PushedComment) =>
  stored.id === pushed.id &&
  stored.task_key === pushed.task_key &&
  stored.body === pushed.body &&
  sameRecordInstant(stored.updated_at, pushed.updated_at) &&
  sameRecordInstant(stored.deleted_at, pushed.deleted_at) &&
  (pushed.actor_user_id == null || stored.actor_user_id === pushed.actor_user_id) &&
  (pushed.actor_name == null || stored.actor_name === pushed.actor_name) &&
  (pushed.agent == null || stored.agent === pushed.agent) &&
  (pushed.run_id == null || stored.run_id === pushed.run_id)

const commentPushChangesAttribution = (stored: StoredCommentPushRow, pushed: PushedComment) =>
  (pushed.actor_user_id != null && stored.actor_user_id !== pushed.actor_user_id) ||
  (pushed.actor_name != null && stored.actor_name !== pushed.actor_name) ||
  (pushed.agent != null && stored.agent !== pushed.agent) ||
  (pushed.run_id != null && stored.run_id !== pushed.run_id)

export function decideHostedCommentPush(
  stored: StoredCommentPushRow | null,
  pushed: PushedComment,
  pushingUserId: string,
): HostedCommentPushDecision {
  if (!stored) {
    if (
      pushed.actor_user_id !== null &&
      pushed.actor_user_id !== undefined &&
      pushed.actor_user_id !== pushingUserId
    )
      return { kind: 'reject', reason: 'new comment claims another member as its author' }
    return { kind: 'apply' }
  }
  if (stored.deleted_at !== null) {
    if (pushed.deleted_at !== null) return { kind: 'duplicate' }
    return { kind: 'reject', reason: DELETED_ON_HOSTED_RECORD_REASON }
  }
  if (commentPushMatches(stored, pushed)) return { kind: 'duplicate' }
  if (stored.actor_user_id === null)
    return { kind: 'reject', reason: 'comment predates recorded authorship and cannot be changed' }
  if (stored.actor_user_id !== pushingUserId)
    return { kind: 'reject', reason: 'comment belongs to another author' }
  if (commentPushChangesAttribution(stored, pushed))
    return { kind: 'reject', reason: 'comment attribution differs from the stored row' }
  return { kind: 'apply' }
}

async function statusEventEquals(tx: SQL, identity: TaskIdentity, row: PushedStatusEvent) {
  const taskId = await taskIdFor(tx, identity.spaceId, row.task_key, row.task_id)
  const matches = (await tx`SELECT 1 FROM hub_task_status_event
    WHERE id=${row.id}::uuid AND space_id=${identity.spaceId}::uuid
      AND project_name=${row.project_name} AND task_key=${row.task_key}
      AND task_id IS NOT DISTINCT FROM ${taskId}::uuid
      AND project_id IS NOT DISTINCT FROM COALESCE(${row.projectId}::uuid,project_id)
      AND (
        (at=${row.at}::timestamptz AND created_at=${row.created_at}::timestamptz
          AND updated_at=${row.updated_at}::timestamptz)
        OR (created_at=at AND updated_at=at AND ${row.created_at}::timestamptz=${row.at}::timestamptz
          AND ${row.updated_at}::timestamptz=${row.at}::timestamptz)
      )
      AND from_status IS NOT DISTINCT FROM ${row.from_status}
      AND to_status=${row.to_status}
      AND actor_user_id IS NOT DISTINCT FROM COALESCE(${row.actor_user_id},actor_user_id)
      AND actor_name IS NOT DISTINCT FROM COALESCE(${row.actor_name},actor_name)
      AND agent IS NOT DISTINCT FROM COALESCE(${row.agent},agent)
      AND run_id IS NOT DISTINCT FROM COALESCE(${row.run_id},run_id)
      AND deleted_at IS NOT DISTINCT FROM ${row.deleted_at}::timestamptz`) as Array<{
    '?column?': 1
  }>
  return matches.length > 0
}

type NotePushChange = Extract<HostedPushChange, { table: typeof HOSTED_NOTE_TABLE }>

async function deleteHostedNoteFromPush(
  tx: SQL,
  identity: TaskIdentity,
  input: Extract<NotePushChange, { op: 'delete' }>,
  current: PushedNote | undefined,
) {
  if (!current || current.deleted_at) return { id: input.id, status: 'duplicate' as const }
  await tx`UPDATE hub_note SET deleted_at=now(),updated_at=now()
    WHERE id=${input.id}::uuid AND space_id=${identity.spaceId}::uuid`
  await tx`UPDATE hub_note_acknowledgement SET deleted_at=now(),updated_at=now()
    WHERE note_id=${input.id}::uuid AND space_id=${identity.spaceId}::uuid AND deleted_at IS NULL`
  return { id: input.id, status: 'applied' as const }
}

async function upsertHostedNoteFromPush(
  tx: SQL,
  identity: TaskIdentity,
  input: Extract<NotePushChange, { op: 'upsert' }>,
  current: PushedNote | undefined,
) {
  if (!current) throw new Error(`no live hosted note matches ${input.id}`)
  const decision = decideNoteUpsert(current, input.row, input.fields)
  if (decision.kind === 'reject') throw new Error(decision.reason)
  if (decision.kind === 'duplicate') return { id: input.id, status: 'duplicate' as const }
  if (decision.kind !== 'patch') throw new Error('an existing note must produce a patch')
  const values = decision.values
  const masked = maskHostedTableWrite('hub_note', values)
  await tx`UPDATE hub_note SET anchors=${masked.anchors!},sightings=${values.sightings!},
    last_seen_at=${values.last_seen_at!}::timestamptz,stale_at=${values.stale_at ?? null}::timestamptz,
    stale_reason=${masked.stale_reason ?? null},promoted_task=${masked.promoted_task ?? null},
    promoted_task_id=${values.promoted_task_id ?? null}::uuid,updated_at=now()
    WHERE id=${input.id}::uuid AND space_id=${identity.spaceId}::uuid`
  return { id: input.id, status: 'applied' as const }
}

async function applyHostedNotePush(
  tx: SQL,
  identity: TaskIdentity,
  input: NotePushChange,
  appliedIndex: number,
) {
  const existing = (await tx`SELECT *,number::int number,revision::int revision FROM hub_note
    WHERE id=${input.id}::uuid AND space_id=${identity.spaceId}::uuid FOR UPDATE`) as PushedNote[]
  assertPushGuards(input, existing[0], appliedIndex)
  return input.op === 'delete'
    ? deleteHostedNoteFromPush(tx, identity, input, existing[0])
    : upsertHostedNoteFromPush(tx, identity, input, existing[0])
}

const PUSHABLE_HUB_CHANGES: Record<PushableHubChangeTable, PushDeclaration> = {
  [HOSTED_TASK_TABLE]: {
    async apply(tx, identity, input, appliedIndex) {
      if (input.table !== HOSTED_TASK_TABLE)
        throw new Error(`${input.table} was routed to the task handler`)
      const existing =
        (await tx`SELECT *,revision::int revision FROM hub_task WHERE id=${input.id}::uuid AND space_id=${identity.spaceId}::uuid FOR UPDATE`) as PushedTask[]
      assertPushGuards(input, existing[0], appliedIndex)
      const decision = decideTaskUpsert(existing[0] ?? null, input.row, input.fields ?? null)
      if (decision.kind === 'reject') throw new Error(decision.reason)
      if (decision.kind === 'duplicate') return { id: input.id, status: 'duplicate' }
      await judgePushedTask(
        existing[0] ?? null,
        maskHostedTableWrite(
          HOSTED_TASK_TABLE,
          decision.kind === 'patch' ? decision.values : input.row,
        ),
        input,
        () => typedDocuments(tx, identity, input.id),
      )
      let adoption: Awaited<ReturnType<typeof mirrorTaskRow>> = null
      if (decision.kind === 'patch')
        await applyTaskPatch(tx, identity, input.id, decision.values, decision.resolveParent)
      else adoption = await mirrorTaskRow(tx, identity, input.row)
      return {
        id: input.id,
        status: 'applied',
        ...(adoption ? { adoptedId: adoption.id } : {}),
      }
    },
  },
  [HOSTED_COMMENT_TABLE]: {
    async apply(tx, identity, input, appliedIndex) {
      if (input.table !== HOSTED_COMMENT_TABLE)
        throw new Error(`${input.table} was routed to the task comment handler`)
      const existing = (await tx`SELECT id::text id,task_key,body,created_at,updated_at,deleted_at,
          actor_user_id,actor_name,agent,run_id,project_name,task_id::text task_id
          ,revision::int revision FROM hub_task_comment WHERE id=${input.id}::uuid
            AND space_id=${identity.spaceId}::uuid FOR UPDATE`) as StoredCommentPushRow[]
      assertPushGuards(input, existing[0], appliedIndex)
      if (insertsOnlyIfAbsent(input) && existing[0] && existing[0].deleted_at === null)
        return { id: input.id, status: 'duplicate' }
      const decision = decideHostedCommentPush(existing[0] ?? null, input.row, identity.userId)
      if (decision.kind === 'reject') throw new Error(decision.reason)
      if (decision.kind === 'duplicate') return { id: input.id, status: 'duplicate' }
      const task = await requireLiveChildTask(tx, identity, input.row)
      judgePushedComment(
        existing[0] ?? null,
        maskHostedTableWrite(HOSTED_COMMENT_TABLE, input.row),
        task,
        input.passedRefusals,
      )
      await mirrorCommentRow(tx, identity, input.row)
      const taskId = await taskIdFor(tx, identity.spaceId, input.row.task_key, input.row.task_id)
      await tx`UPDATE hub_task SET updated_at=GREATEST(updated_at,${input.row.updated_at}::timestamptz),last_seen=GREATEST(last_seen,${input.row.updated_at}::timestamptz) WHERE id=${taskId}::uuid AND space_id=${identity.spaceId}::uuid`
      return { id: input.id, status: 'applied' }
    },
  },
  [HOSTED_DOCUMENT_TABLE]: {
    async apply(tx, identity, input, appliedIndex) {
      if (input.table !== HOSTED_DOCUMENT_TABLE) throw new Error('wrong document handler')
      const existing =
        (await tx`SELECT * FROM hub_task_document WHERE id=${input.id}::uuid AND space_id=${identity.spaceId}::uuid FOR UPDATE`) as PushedDocument[]
      assertPushGuards(input, existing[0], appliedIndex)
      if (input.op === 'delete') {
        if (!existing.length || existing[0]!.deleted_at)
          return { id: input.id, status: 'duplicate' }
        await tx`UPDATE hub_task_document SET deleted_at=now(),updated_at=now() WHERE id=${input.id}::uuid AND space_id=${identity.spaceId}::uuid`
        return { id: input.id, status: 'applied' }
      }
      const task = await requireLiveChildTask(tx, identity, input.row)
      const decision = decideDocumentUpsert(existing[0] ?? null, input.row, input.fields ?? null)
      if (decision.kind === 'reject') throw new Error(decision.reason)
      if (decision.kind === 'duplicate') return { id: input.id, status: 'duplicate' }
      const stored = existing[0]
      judgePushedDocument(
        stored ?? null,
        maskHostedTableWrite(
          HOSTED_DOCUMENT_TABLE,
          decision.kind === 'patch' ? decision.values : input.row,
        ),
        task,
        input,
      )
      if (stored) {
        const next = maskHostedTableWrite(
          HOSTED_DOCUMENT_TABLE,
          decision.kind === 'patch' ? decision.values : input.row,
        )
        if (keepsPreviousVersion(stored, next))
          await keepHostedPreviousVersion(tx, identity, stored)
      }
      if (decision.kind === 'patch') {
        const values = maskHostedTableWrite(HOSTED_DOCUMENT_TABLE, decision.values)
        const has = (field: keyof PushedDocument) => Object.hasOwn(values, field)
        await tx`UPDATE hub_task_document SET
          role=CASE WHEN ${has('role')} THEN ${values.role ?? null} ELSE role END,
          title=CASE WHEN ${has('title')} THEN ${values.title ?? ''} ELSE title END,
          body=CASE WHEN ${has('body')} THEN ${values.body ?? ''} ELSE body END,
          version=CASE WHEN ${has('version')} THEN ${values.version ?? ''} ELSE version END,
          updated_at=${values.updated_at!}::timestamptz
          WHERE id=${input.id}::uuid AND space_id=${identity.spaceId}::uuid`
      } else await mirrorDocumentRow(tx, identity, input.row)
      return { id: input.id, status: 'applied' }
    },
  },
  [HOSTED_STATUS_EVENT_TABLE]: {
    async apply(tx, identity, input) {
      if (input.table !== HOSTED_STATUS_EVENT_TABLE)
        throw new Error(`${input.table} was routed to the status event handler`)
      const row = input.row
      const existing = (await tx`SELECT id FROM hub_task_status_event WHERE id=${input.id}::uuid
          AND space_id=${identity.spaceId}::uuid`) as Array<{ id: string }>
      if (existing.length) {
        if (!(await statusEventEquals(tx, identity, row)))
          throw new Error(`hub_task_status_event ${input.id} differs from the pushed row`)
        return { id: input.id, status: 'duplicate' }
      }
      const adoption = await mirrorStatusEventRow(tx, identity, row)
      if (adoption) return { id: input.id, status: 'duplicate', adoptedId: adoption.id }
      return { id: input.id, status: 'applied' }
    },
  },
  [HOSTED_INTERVAL_TABLE]: {
    async apply(tx, identity, input) {
      if (input.table !== HOSTED_INTERVAL_TABLE)
        throw new Error(`${input.table} was routed to the interval handler`)
      const outcome = await applyIntervalChangeInTransaction(tx, identity, input)
      return { id: input.id, ...outcome }
    },
  },
  [HOSTED_DAY_TABLE]: {
    async apply(tx, identity, input) {
      if (input.table !== HOSTED_DAY_TABLE)
        throw new Error(`${input.table} was routed to the day handler`)
      const status = await applyDayChangeInTransaction(tx, identity, input)
      return { id: input.id, status }
    },
  },
  [HOSTED_NOTE_TABLE]: {
    async apply(tx, identity, input, appliedIndex) {
      if (input.table !== HOSTED_NOTE_TABLE) throw new Error('wrong note handler')
      return applyHostedNotePush(tx, identity, input as NotePushChange, appliedIndex)
    },
  },
  [HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE]: {
    async apply(tx, identity, input) {
      if (input.table !== HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE)
        throw new Error(`${input.table} was routed to the note acknowledgement handler`)
      const row: PushedNoteAcknowledgement = input.row
      const note = (await tx`SELECT id FROM hub_note WHERE id=${row.note_id}::uuid
        AND space_id=${identity.spaceId}::uuid AND deleted_at IS NULL`) as Array<{ id: string }>
      if (!note.length) throw new Error(DELETED_ON_HOSTED_RECORD_REASON)
      const projectId = await storedHubProjectId(tx, identity.spaceId, {
        projectId: row.projectId,
        projectName: row.project_name,
      })
      const existing = (await tx`SELECT * FROM hub_note_acknowledgement
        WHERE space_id=${identity.spaceId}::uuid AND note_id=${row.note_id}::uuid
        AND session_id=${row.session_id} FOR UPDATE`) as Array<
        PushedNoteAcknowledgement & { project_id: string | null }
      >
      const old = existing[0]
      const decision = decideNoteAcknowledgementUpsert(old ?? null, row)
      const storedProjectId = old?.project_id == null ? null : String(old.project_id)
      const sameProject = storedProjectId === projectId && old?.project_name === row.project_name
      if (decision.kind === 'duplicate' && sameProject)
        return {
          id: input.id,
          status: 'duplicate',
          ...(old!.id !== input.id ? { adoptedId: old!.id } : {}),
        }
      const adoptedId = old?.id ?? input.id
      const values = decision.kind === 'patch' ? decision.values : row
      await tx`INSERT INTO hub_note_acknowledgement
        (id,space_id,project_name,project_id,note_id,session_id,acknowledged_at,sightings,created_at,updated_at,deleted_at)
        VALUES (${adoptedId}::uuid,${identity.spaceId}::uuid,${row.project_name},${projectId}::uuid,
        ${row.note_id}::uuid,
        ${row.session_id},${values.acknowledged_at!}::timestamptz,${values.sightings!},
        ${row.created_at}::timestamptz,${values.updated_at ?? row.updated_at}::timestamptz,NULL)
        ON CONFLICT(space_id,note_id,session_id) DO UPDATE SET
        project_name=excluded.project_name,project_id=excluded.project_id,
        acknowledged_at=excluded.acknowledged_at,sightings=excluded.sightings,
        updated_at=excluded.updated_at,deleted_at=NULL`
      return { id: input.id, status: 'applied', ...(adoptedId !== input.id ? { adoptedId } : {}) }
    },
  },
}

function rejectedPushOutcome(input: ParsedHostedPushChange, error: unknown): HostedPushOutcome {
  if (!(error instanceof DayIdentityConflictError))
    return {
      id: input.id,
      status: 'rejected',
      reason: hostedShapeReason(error) ?? (error as Error).message,
    }
  return {
    id: input.id,
    status: 'rejected',
    reason: error.message,
    conflict: {
      code: error.code,
      day: error.day,
      incomingId: error.incomingId,
      existingId: error.existingId,
      machineId: error.machineId,
    },
  }
}

function isWholeBatchPushError(error: unknown): boolean {
  return (
    error instanceof HostedPreconditionRequiredError ||
    error instanceof HostedRevisionConflictError ||
    error instanceof HostedChangeIdMismatchError
  )
}

export async function applyHostedPushChangesInTransaction(
  tx: SQL,
  identity: TaskIdentity,
  inputs: ParsedHostedPushChange[],
): Promise<HostedPushOutcome[]> {
  const positions = new Map(inputs.map((input, index) => [input.id, index]))
  const ordered = orderHostedPushChanges(inputs).map((input) => ({
    input,
    index: positions.get(input.id)!,
  }))
  const outcomes = new Array<HostedPushOutcome>(inputs.length)
  for (const { input, index } of ordered) {
    const fingerprint = changeFingerprint(input)
    await tx.unsafe('SAVEPOINT hub_push_row')
    let replayProbeCompleted = false
    let outcome: HostedPushOutcome
    try {
      const replay = await replayedOutcome(tx, identity, input, fingerprint, index)
      replayProbeCompleted = true
      if (replay) {
        await tx.unsafe('RELEASE SAVEPOINT hub_push_row')
        outcomes[index] = replay
        continue
      }
      outcome = await PUSHABLE_HUB_CHANGES[input.table]!.apply(tx, identity, input, index)
      await rememberOutcome(tx, identity, input, fingerprint, outcome, index)
      await tx.unsafe('RELEASE SAVEPOINT hub_push_row')
    } catch (error) {
      await tx.unsafe('ROLLBACK TO SAVEPOINT hub_push_row')
      await tx.unsafe('RELEASE SAVEPOINT hub_push_row')
      if (isWholeBatchPushError(error)) throw error
      if (!replayProbeCompleted) throw error
      outcome = rejectedPushOutcome(input, error)
    }
    outcomes[index] = outcome
  }
  return outcomes
}

export async function applyHostedPushChanges(
  client: SQL,
  identity: TaskIdentity,
  inputs: ParsedHostedPushChange[],
) {
  return withHostedTenant(client, identity, (tx) =>
    applyHostedPushChangesInTransaction(tx, identity, inputs),
  )
}
