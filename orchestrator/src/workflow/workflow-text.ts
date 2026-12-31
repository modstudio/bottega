// concern: workflows
/** Owns cursor-local text attachments, their reads and the pure decisions governing their lifetime. */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { RECORD_ID_PATTERN_SOURCE } from '../../../shared/record-id.ts'
import { db, writableDb } from '../database/db.ts'
import { assertOrchestratorProse } from '../prose-service.ts'
import { isClosedStageState } from '../record/record-task-flow-contract.ts'
import { taskFlowRequestId } from '../record/record-task-flow-write-contract.ts'
import { taskFlowWriteTarget } from '../record/record-task-flow-write-target.ts'
import { type FlowCursorRow, isFlowCursor, refuseUnsupportedFlow } from './flow-cursor-row.ts'
import { saveTaskFlow } from './task-flow-save.ts'
import { taskFlowReadStore, taskFlowStoreMode } from './task-flow-store.ts'
import { sqliteTaskFlowLocalStore } from './task-flow-store-sqlite.ts'
import type { TaskFlowStageCursorRow } from './task-flow-store-types.ts'
import { unresolvedHubTaskKeyRefusal } from './workflow-cursor-format.ts'
import { hubTrackerKeyNamesNoTask } from './workflow-cursor-project.ts'
import type { WorkflowCursorContext } from './workflow-cursor-selection.ts'
import { selectWorkflowCursor } from './workflow-cursor-selection.ts'
import type { CursorState } from './workflow-cursor-transition.ts'
import { renewOwnedFlow } from './workflow-lease-renewal.ts'
import { linkResolvedWorkflowTask } from './workflow-task-linking.ts'
import { missingWorkflowTextMessage, WorkflowTextNotHeldError } from './workflow-text-missing.ts'

export const WORKFLOW_TEXT_ATTACHMENT_MAX_BYTES = 32 * 1024
export const WORKFLOW_TEXT_CURSOR_MAX_BYTES = 64 * 1024
const WORKFLOW_TEXT_ATTACHMENT_PREFIX = 'attached-text:'

export const workflowTextAttachmentToken = (id: string): string =>
  `${WORKFLOW_TEXT_ATTACHMENT_PREFIX}${id}`

const WORKFLOW_TEXT_ATTACHMENT_PATTERN = new RegExp(
  `${WORKFLOW_TEXT_ATTACHMENT_PREFIX}${RECORD_ID_PATTERN_SOURCE}`,
  'gi',
)

export function workflowTextAttachmentTokens(text: string): string[] {
  return [...text.matchAll(WORKFLOW_TEXT_ATTACHMENT_PATTERN)].map((match) => match[0].toLowerCase())
}

export function redactWorkflowTextAttachmentTokens(text: string, replacement: string): string {
  return text.replace(WORKFLOW_TEXT_ATTACHMENT_PATTERN, replacement)
}

export const workflowTextAttachmentId = (reference: string): string =>
  reference.startsWith(WORKFLOW_TEXT_ATTACHMENT_PREFIX)
    ? reference.slice(WORKFLOW_TEXT_ATTACHMENT_PREFIX.length)
    : reference

export type WorkflowTextLinkState = 'linked' | 'keyless' | 'unresolved'

export function workflowTextLinkState(row: {
  workflow_key?: string | null
  task_record_id?: string | null
}): WorkflowTextLinkState {
  if (row.task_record_id) return 'linked'
  return row.workflow_key?.trim() ? 'unresolved' : 'keyless'
}

function unresolvedWorkflowTextReport(input: {
  linkState: WorkflowTextLinkState
  textIds: readonly string[]
  workflowKey: string
  project: string
}): string {
  if (input.linkState !== 'unresolved' || input.textIds.length === 0) return ''
  const tokens = input.textIds.map(workflowTextAttachmentToken).join(', ')
  return (
    `${tokens} stayed attached because workflow key ${input.workflowKey} in project ${input.project} has an unresolved task link; ` +
    `they stay in the workflow record, readable with ${PLATFORM_SLUG} workflow text show <reference>`
  )
}

export async function unresolvedWorkflowTextReportForStage(
  row: {
    record_id: string
    id: number
    workflow_key: string
    task_record_id: string | null
    project: string
  },
  closesText: boolean,
  database: Database,
  client?: WorkflowCursorContext['taskFlowClient'],
): Promise<string> {
  if (!closesText) return ''
  const linkState = workflowTextLinkState(row)
  if (linkState !== 'unresolved') return ''
  return unresolvedWorkflowTextReport({
    linkState,
    textIds: await taskFlowReadStore(
      database,
      client,
      isFlowCursor(row) ? row : undefined,
    ).textRecordIdsForStage(row.record_id),
    workflowKey: row.workflow_key,
    project: row.project,
  })
}

export type WorkflowTextRow = {
  id: string
  cursorId: string
  stepOrdinal: number
  stepSlug: string
  body: string
  writtenAt?: string
}

type AttachDecision = { action: 'allow' } | { action: 'refuse'; message: string }

export function decideWorkflowTextAttach(input: {
  state: CursorState
  ownerSession: string | null
  callerSession: string | null | undefined
  attachmentBytes: number
  cursorBytes: number
}): AttachDecision {
  if (isClosedStageState(input.state))
    return {
      action: 'refuse',
      message: `workflow cursor is ${input.state}; attach to a live cursor`,
    }
  if (!input.callerSession || input.ownerSession !== input.callerSession)
    return {
      action: 'refuse',
      message: 'workflow cursor belongs to another session; attach from the session that owns it',
    }
  return decideWorkflowTextSize(input)
}

function decideWorkflowTextSize(input: {
  attachmentBytes: number
  cursorBytes: number
}): AttachDecision {
  if (input.attachmentBytes > WORKFLOW_TEXT_ATTACHMENT_MAX_BYTES)
    return {
      action: 'refuse',
      message:
        `WORKFLOW_TEXT_ATTACHMENT_MAX_BYTES is ${WORKFLOW_TEXT_ATTACHMENT_MAX_BYTES} bytes; ` +
        `the attachment is ${input.attachmentBytes} bytes; shorten the text and attach it again`,
    }
  const total = input.cursorBytes + input.attachmentBytes
  if (total > WORKFLOW_TEXT_CURSOR_MAX_BYTES)
    return {
      action: 'refuse',
      message:
        `WORKFLOW_TEXT_CURSOR_MAX_BYTES is ${WORKFLOW_TEXT_CURSOR_MAX_BYTES} bytes; ` +
        `the cursor would hold ${total} bytes; shorten the text or finish or abandon this cursor`,
    }
  return { action: 'allow' }
}

export function attachedTextReferenceMeetsFloor(input: {
  cursorId: string
  stepOrdinal: number
  stepSlug: string
  attachment: WorkflowTextRow | null
}): boolean {
  const row = input.attachment
  return Boolean(
    row &&
      row.cursorId === input.cursorId &&
      row.stepOrdinal === input.stepOrdinal &&
      row.stepSlug === input.stepSlug,
  )
}

export function workflowTextFacts(
  needs: readonly string[],
  rows: readonly WorkflowTextRow[],
): { workflowText: { stepSlug: string; body: string }[] } | Record<string, never> {
  if (!needs.includes('workflow-text')) return {}
  return {
    workflowText: [...rows]
      .sort(
        (left, right) => left.stepOrdinal - right.stepOrdinal || left.id.localeCompare(right.id),
      )
      .map(({ stepSlug, body }) => ({ stepSlug, body })),
  }
}

export async function withWorkflowTextFacts<
  Step extends { needs: readonly string[]; facts: Record<string, unknown> },
>(
  step: Step,
  cursorId: string,
  d: Database,
  client?: WorkflowCursorContext['taskFlowClient'],
  flow?: FlowCursorRow,
): Promise<Step> {
  return {
    ...step,
    facts: {
      ...step.facts,
      ...workflowTextFacts(step.needs, await workflowTextRows(cursorId, d, client, flow)),
    },
  }
}

async function workflowTextRows(
  cursorId: string,
  d: Database,
  client?: WorkflowCursorContext['taskFlowClient'],
  flow?: FlowCursorRow,
): Promise<WorkflowTextRow[]> {
  const store = taskFlowReadStore(d, client, flow)
  const stage = flow ?? (await store.stageByRecordId(cursorId))
  const rows = stage?.task_flow_record_id
    ? await store.textsForFlowLineage(stage.task_flow_record_id, cursorId)
    : await store.textsForStage(cursorId)
  return rows.map((row) => ({
    id: row.id,
    cursorId: row.cursor_record_id,
    stepOrdinal: row.step_ordinal,
    stepSlug: row.step_slug,
    body: row.body,
  }))
}

type AttachCursorRow = {
  id: number
  record_id: string
  project: string
  session_id: string | null
  ordinal: number
  step_slug: string
  state: CursorState
  revision: number
  updated_at: string
}

async function attachSelectedWorkflowText(
  row: AttachCursorRow,
  body: string,
  context: WorkflowCursorContext,
  recordId: string,
  _createdAt: string,
  d: Database,
): Promise<string> {
  const existing = await taskFlowReadStore(d, context.taskFlowClient).textByRecordId(recordId)
  if (existing) {
    if (
      existing.cursor_record_id !== row.record_id ||
      existing.step_ordinal !== row.ordinal + 1 ||
      existing.step_slug !== row.step_slug ||
      existing.body !== body
    )
      throw new Error(`workflow text ${recordId} already exists with different values`)
    return workflowTextAttachmentToken(recordId)
  }
  const attachmentBytes = Buffer.byteLength(body, 'utf8')
  const cursorBytes = (await workflowTextRows(row.record_id, d, context.taskFlowClient)).reduce(
    (total, attachment) => total + Buffer.byteLength(attachment.body, 'utf8'),
    0,
  )
  const decision = decideWorkflowTextAttach({
    state: row.state,
    ownerSession: row.session_id,
    callerSession: context.session,
    attachmentBytes,
    cursorBytes,
  })
  if (decision.action === 'refuse') throw new Error(decision.message)
  return workflowTextAttachmentToken(recordId)
}

function attachTextIntent(row: AttachCursorRow, body: string) {
  const recordId = taskFlowRequestId('attach-text', [
    row.record_id,
    String(row.ordinal + 1),
    row.step_slug,
    body,
  ])
  return {
    recordId,
    createdAt: row.updated_at,
    input: {
      requestId: taskFlowRequestId('attach-text', [recordId]),
      rows: [
        {
          id: recordId,
          stageRecordId: row.record_id,
          stepOrdinal: row.ordinal + 1,
          stepSlug: row.step_slug,
          body,
          createdAt: row.updated_at,
        },
      ],
    },
  }
}

async function attachFlowText(
  row: FlowCursorRow,
  body: string,
  context: WorkflowCursorContext,
  database: Database,
): Promise<string> {
  refuseUnsupportedFlow(row, 'attach-text')
  if (!row.attempt_id) throw new Error(`flow ${row.id} has no open step; select an open flow`)
  const { recordId, input } = attachTextIntent(row, body)
  const token = workflowTextAttachmentToken(recordId)
  const rows = await workflowTextRows(row.record_id, database, context.taskFlowClient, row)
  const existing = rows.find(({ id }) => id === recordId)
  if (!existing) {
    const size = decideWorkflowTextSize({
      attachmentBytes: Buffer.byteLength(body, 'utf8'),
      cursorBytes: rows.reduce(
        (total, attachment) => total + Buffer.byteLength(attachment.body, 'utf8'),
        0,
      ),
    })
    if (size.action === 'refuse') throw new Error(size.message)
  }
  const held = await renewOwnedFlow(
    row,
    context.session,
    database,
    context.taskFlowClient,
    context.flowTakeoverNotice,
  )
  if (existing) return token
  return saveTaskFlow('attach-text', input, {
    target: taskFlowWriteTarget(held, database),
    client: context.taskFlowClient,
    after: () => token,
  })
}

async function attachWorkflowTextByHandleUnchecked(
  cursor: number,
  body: string,
  context: WorkflowCursorContext,
  d: Database,
  checkOwner: (project: string) => Promise<void>,
): Promise<string> {
  const row = (await selectWorkflowCursor(
    {},
    cursor,
    undefined,
    d,
    undefined,
    undefined,
    context.taskFlowClient,
    context.workflowKey,
  )) as AttachCursorRow
  await checkOwner(row.project)
  if (isFlowCursor(row)) return attachFlowText(row, body, context, d)
  const { recordId, createdAt, input } = attachTextIntent(row, body)
  const token = await attachSelectedWorkflowText(row, body, context, recordId, createdAt, d)
  return saveTaskFlow('attach-text', input, {
    target: taskFlowWriteTarget(row.project, d),
    client: context.taskFlowClient,
    before: (_store, hosted) => {
      if (!hosted) {
        const revision = sqliteTaskFlowLocalStore(d).stageRevision(row.record_id)
        if (revision === null || revision !== row.revision)
          throw new Error(
            `cursor ${cursor} changed while text was attached; rerun the attach command`,
          )
      }
    },
    after: () => token,
  })
}

async function attachWorkflowTextUnchecked(
  identity: { project: string; workflow: string; mode: string; key?: string },
  cursor: number | undefined,
  body: string,
  context: WorkflowCursorContext,
  d: Database = writableDb(),
): Promise<string> {
  if (identity.key && hubTrackerKeyNamesNoTask(identity.project, context.taskRecordId, d))
    throw new Error(unresolvedHubTaskKeyRefusal(identity.key))
  const select = () =>
    selectWorkflowCursor(
      identity,
      cursor,
      context.session,
      d,
      context.taskRecordId,
      context.taskStatusCategory,
      context.taskFlowClient,
      context.workflowKey,
    )
  if (cursor !== undefined) {
    const explicit = await select()
    if (isFlowCursor(explicit)) return attachFlowText(explicit, body, context, d)
  }
  const link = { ...context, workflowKey: identity.key }
  await linkResolvedWorkflowTask(identity.project, link, d)
  const row = await select()
  if (!row) throw new Error('workflow has no live cursor; fetch its current step first')
  const { recordId, createdAt, input } = attachTextIntent(row, body)
  const token = await attachSelectedWorkflowText(row, body, context, recordId, createdAt, d)
  return saveTaskFlow('attach-text', input, {
    target: taskFlowWriteTarget(row.project, d),
    client: context.taskFlowClient,
    before: (_store, hosted) => {
      if (!hosted) {
        const revision = sqliteTaskFlowLocalStore(d).stageRevision(row.record_id)
        if (revision === null || revision !== row.revision)
          throw new Error(
            `workflow cursor changed while text was attached; rerun the attach command`,
          )
      }
    },
    after: () => token,
  })
}

export async function attachWorkflowTextByHandle(
  cursor: number,
  body: string,
  context: WorkflowCursorContext,
  d: Database = writableDb(),
  checkOwner: (project: string) => Promise<void>,
): Promise<string> {
  await assertOrchestratorProse([{ field: 'text', text: body, prior: null }])
  return attachWorkflowTextByHandleUnchecked(cursor, body, context, d, checkOwner)
}

export async function attachWorkflowText(
  identity: { project: string; workflow: string; mode: string; key?: string },
  cursor: number | undefined,
  body: string,
  context: WorkflowCursorContext,
  d: Database = writableDb(),
): Promise<string> {
  await assertOrchestratorProse([{ field: 'text', text: body, prior: null }])
  return attachWorkflowTextUnchecked(identity, cursor, body, context, d)
}

export function workflowTextIdsToDelete(input: {
  linkState: WorkflowTextLinkState
  rowIds: readonly string[]
  copiedIds: ReadonlySet<string>
}): string[] {
  if (input.linkState === 'unresolved') return []
  return input.linkState === 'linked'
    ? input.rowIds.filter((id) => input.copiedIds.has(id))
    : [...input.rowIds]
}

export async function advanceTextDeletionIds(
  row: TaskFlowStageCursorRow,
  closesText: boolean,
  database: Database,
  client?: WorkflowCursorContext['taskFlowClient'],
): Promise<string[]> {
  if (!closesText) return []
  return await workflowTextDeletionIds(
    row.record_id,
    workflowTextLinkState(row),
    database,
    client,
    isFlowCursor(row) ? row : undefined,
  )
}

export async function workflowTextDeletionIds(
  cursorId: string,
  linkState: WorkflowTextLinkState,
  d: Database,
  client?: WorkflowCursorContext['taskFlowClient'],
  flow?: FlowCursorRow,
): Promise<string[]> {
  const store = taskFlowReadStore(d, client, flow)
  const rowIds = await store.textRecordIdsForStage(cursorId)
  const copiedIds = new Set(await store.copiedTextRecordIdsForStage(cursorId))
  const deletable = workflowTextIdsToDelete({ linkState, rowIds, copiedIds })
  return deletable
}

export async function showWorkflowText(
  idInput: string,
  database: Database = db(),
): Promise<
  | { kind: 'live'; id: string; cursor: number; stepSlug: string; body: string }
  | { kind: 'redirect'; id: string; documentReference: string }
> {
  const id = workflowTextAttachmentId(idInput)
  const store = taskFlowReadStore(database)
  const live = await store.liveTextAttachment(id)
  if (live)
    return { kind: 'live', id, cursor: live.cursor, stepSlug: live.step_slug, body: live.body }
  const copied = await store.copiedTextReference(id)
  if (copied) return { kind: 'redirect', id, documentReference: copied }
  const token = workflowTextAttachmentToken(id)
  const message = missingWorkflowTextMessage(token, taskFlowStoreMode(database))
  throw new WorkflowTextNotHeldError(message.condition, message.remedy)
}
