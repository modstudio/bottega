// concern: hosted task-flow writes
/** Applies tenant-bound workflow command intents with optimistic revisions and request idempotency.
 * Every intent locks task_flow first, task_flow_stage second, and child rows last. Compose takes
 * the seq row lock after the task_flow row lock, inside insertStage.
 */

import type { SQL } from 'bun'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { maskHostedTableWrite } from '../../../shared/hosted-secret-mask.ts'
import { bindJsonb } from '../../../shared/record/jsonb-sql.ts'
import { bindTenant, type TenantPrincipal } from '../../../shared/record/tenant.ts'
import { DocRevisionConflictError, RECORD_DIFFERENT_CONTENT } from '../doc/doc-revision-conflict.ts'
import { handoffSourceRefusal, handoffTargetRefusal } from '../workflow/workflow-handoff-refusal.ts'
import { isUniqueViolation } from './record-config-error.ts'
import { recordPool } from './record-pool.ts'
import { allocateRecordSequence, FLOW_NUMBER_SEQUENCE } from './record-sequence.ts'
import { isClosedStageState } from './record-task-flow-contract.ts'
import { reserveHostedCursor } from './record-task-flow-reservation.ts'
import {
  TASK_FLOW_ADOPT_OPEN_SLOT_REFUSAL,
  type TaskFlowComposeResult,
  type TaskFlowImportResult,
  type TaskFlowIntent,
  type TaskFlowIntentBody,
  type TaskFlowIntentResult,
  workflowHandoffTrail,
} from './record-task-flow-write-contract.ts'
import {
  decideRevisionPreflight,
  decideRevisionWrite,
  type OpenSlotHolder,
  openSlotAdmits,
  recordColumnName,
  repinWriteRefusal,
  sameRecordValue,
} from './record-task-flow-write-decision.ts'

type Tenant = { url: string } & TenantPrincipal
type Mutation = { id: string; expectedRevision: number; values: Record<string, unknown> }
type RevisionRow = { revision: number | string; last_request_id: string | null }
type ComposeBody = TaskFlowIntentBody<'compose'>
type ImportBody = TaskFlowIntentBody<'import'>
type StageUpdateBody = TaskFlowIntentBody<'stage-update'>
type RepinBody = TaskFlowIntentBody<'repin'>
type AdoptBody = TaskFlowIntentBody<'adopt'>
type HandoffBody = TaskFlowIntentBody<'handoff'>
type StageMutationBody =
  | TaskFlowIntentBody<'advance'>
  | TaskFlowIntentBody<'await-ruling'>
  | TaskFlowIntentBody<'abandon'>
type JsonBinder = (sql: SQL, value: unknown) => unknown

const jsonColumns = new Set(['arguments', 'closed_step_notes', 'satisfied_evidence', 'step_plan'])
const isJsonColumn = (column: string) => jsonColumns.has(column)

function conflict(
  table: string,
  id: string,
  currentRevision: number | null,
  reason: 'stale-revision' | 'already-exists' = 'stale-revision',
): never {
  return refusal(
    `${table} ${id} does not satisfy the requested write precondition`,
    `${table}.id=${id}`,
    reason,
    currentRevision == null ? null : String(currentRevision),
  )
}

function refusal(
  message: string,
  condition: string,
  reason: 'stale-revision' | 'already-exists',
  currentRevision: string | null = null,
): never {
  throw new DocRevisionConflictError(message, condition, reason, currentRevision)
}

async function revisionDecision(
  tx: SQL,
  table: 'task_flow' | 'task_flow_stage',
  mutation: Mutation,
  requestId: string,
): Promise<'write' | 'retry'> {
  const rows = (await tx.unsafe(
    `SELECT revision,last_request_id::text FROM ${table} WHERE id=$1::uuid FOR UPDATE`,
    [mutation.id],
  )) as RevisionRow[]
  const row = rows[0]
  if (!row) conflict(table, mutation.id, null)
  const decision = decideRevisionWrite(
    row ? { revision: Number(row.revision), lastRequestId: row.last_request_id } : null,
    mutation.expectedRevision,
    requestId,
  )
  if (decision.kind === 'conflict') return conflict(table, mutation.id, decision.currentRevision)
  return decision.kind
}

async function updateRevisionRow(
  tx: SQL,
  table: 'task_flow' | 'task_flow_stage',
  mutation: Mutation,
  requestId: string,
): Promise<number> {
  if ((await revisionDecision(tx, table, mutation, requestId)) === 'retry')
    return mutation.expectedRevision + 1
  const entries = Object.entries(mutation.values)
  const assignments = entries.map(([key], index) => {
    const column = recordColumnName(key)
    return `${column}=$${index + 1}${isJsonColumn(column) ? '::jsonb' : ''}`
  })
  const parameters = entries.map(([, value]) => value)
  parameters.push(requestId, mutation.id, mutation.expectedRevision)
  const request = entries.length + 1
  const id = entries.length + 2
  const expected = entries.length + 3
  const rows = (await tx.unsafe(
    `UPDATE ${table} SET ${assignments.join(',')},revision=$${expected}+1,last_request_id=$${request}::uuid
     WHERE id=$${id}::uuid AND revision=$${expected} RETURNING revision`,
    parameters,
  )) as Array<{ revision: number | string }>
  if (!rows[0]) conflict(table, mutation.id, null)
  return Number(rows[0]!.revision)
}

async function preflightMutations(
  tx: SQL,
  mutations: Array<{ table: 'task_flow' | 'task_flow_stage'; mutation: Mutation }>,
  requestId: string,
): Promise<'write' | 'retry'> {
  const decisions: Array<{
    table: 'task_flow' | 'task_flow_stage'
    mutation: Mutation
    decision: 'write' | 'retry'
  }> = []
  for (const { table, mutation } of mutations)
    decisions.push({
      table,
      mutation,
      decision: await revisionDecision(tx, table, mutation, requestId),
    })
  const preflight = decideRevisionPreflight(decisions.map(({ decision }) => decision))
  if (preflight.kind === 'retry') return 'retry'
  if (preflight.kind === 'partial-retry') {
    const partialRetry = decisions[preflight.index]!
    conflict(
      partialRetry.table,
      partialRetry.mutation.id,
      partialRetry.mutation.expectedRevision + 1,
    )
  }
  return 'write'
}

async function existingRow(tx: SQL, table: string, id: string) {
  return (
    (await tx.unsafe(`SELECT * FROM ${table} WHERE id=$1::uuid FOR UPDATE`, [id])) as Array<
      Record<string, unknown>
    >
  )[0]
}

function assertSameInsert(
  table: string,
  id: string,
  existing: Record<string, unknown>,
  values: Record<string, unknown>,
) {
  for (const [key, value] of Object.entries(values)) {
    const column = recordColumnName(key)
    if (!sameRecordValue(existing[column], value))
      refusal(`${table} ${id} ${RECORD_DIFFERENT_CONTENT}`, `${table}.id=${id}`, 'already-exists')
  }
}

async function insertFlow(
  tx: SQL,
  spaceId: string,
  requestId: string,
  row: Record<string, unknown>,
  revision = 1,
): Promise<number> {
  const existing = await existingRow(tx, 'task_flow', String(row.id))
  if (existing) {
    assertSameInsert('task_flow', String(row.id), existing, row)
    return Number(existing.revision)
  }
  await tx`INSERT INTO task_flow
    (id,space_id,project_id,task_id,parent_flow_record_id,state,open_stage_record_id,opening_machine_id,updated_machine_id,
     revision,last_request_id,created_at,updated_at)
    VALUES (${row.id}::uuid,${spaceId}::uuid,${row.projectId}::uuid,${row.taskId}::uuid,${row.parentFlowRecordId}::uuid,${row.state},
      ${row.openStageRecordId}::uuid,${row.openingMachineId}::uuid,${row.updatedMachineId}::uuid,
      ${revision},${requestId}::uuid,${row.createdAt}::timestamptz,${row.updatedAt}::timestamptz)`
  return revision
}

async function insertStage(
  tx: SQL,
  spaceId: string,
  requestId: string,
  row: Record<string, unknown>,
  options: { revision?: number; number?: number; jsonb?: JsonBinder } = {},
): Promise<{ revision: number; number: number }> {
  const { revision = 1, jsonb = bindJsonb, number: allocatedNumber } = options
  const flow =
    (await tx`SELECT project_id::text FROM task_flow WHERE id=${row.flowRecordId}::uuid FOR UPDATE`) as Array<{
      project_id: string
    }>
  if (!flow[0])
    refusal('parent flow not found', `task_flow.id=${String(row.flowRecordId)}`, 'stale-revision')
  if (flow[0].project_id !== row.projectId)
    refusal(
      `parent flow project ${flow[0].project_id} does not match stage project ${String(row.projectId)}`,
      `task_flow.id=${String(row.flowRecordId)}`,
      'stale-revision',
    )
  const existing = await existingRow(tx, 'task_flow_stage', String(row.id))
  if (existing) {
    assertSameInsert('task_flow_stage', String(row.id), existing, row)
    if (existing.number == null)
      conflict('task_flow_stage', String(row.id), Number(existing.revision), 'already-exists')
    return { revision: Number(existing.revision), number: Number(existing.number) }
  }
  const number =
    allocatedNumber ??
    (await allocateRecordSequence(tx, spaceId, String(row.projectId), FLOW_NUMBER_SEQUENCE))
  await tx`INSERT INTO task_flow_stage
    (id,space_id,flow_record_id,project_id,number,workflow,mode,workflow_key,instance_id,session_id,
     workflow_version_id,catalogue_version_id,arguments,active_ordinal,active_slug,state,closed_step_notes,
     question,autonomy,enforcement,total_steps,opened_machine_id,taken_over_from_machine_id,
     last_advanced_machine_id,handed_off_from_record_id,revision,last_request_id,created_at,updated_at,step_plan)
    VALUES (${row.id}::uuid,${spaceId}::uuid,${row.flowRecordId}::uuid,${row.projectId}::uuid,${number},
      ${row.workflow},${row.mode},${row.workflowKey},${row.instanceId},${row.sessionId},
      ${row.workflowVersionId}::uuid,${row.catalogueVersionId}::uuid,${jsonb(tx, row.arguments)},
      ${row.activeOrdinal},${row.activeSlug},${row.state},${jsonb(tx, row.closedStepNotes)},
      ${row.question},${row.autonomy},${row.enforcement},${row.totalSteps},${row.openedMachineId}::uuid,
      ${row.takenOverFromMachineId}::uuid,${row.lastAdvancedMachineId}::uuid,
      ${row.handedOffFromRecordId ?? null}::uuid,${revision},${requestId}::uuid,
      ${row.createdAt}::timestamptz,${row.updatedAt}::timestamptz,
      ${row.stepPlan ? jsonb(tx, row.stepPlan) : null})`
  return { revision, number }
}

async function insertObligation(
  tx: SQL,
  spaceId: string,
  row: Record<string, unknown>,
  jsonb: JsonBinder = bindJsonb,
) {
  const existing = await existingRow(tx, 'workflow_obligation', String(row.id))
  if (existing) return assertSameInsert('workflow_obligation', String(row.id), existing, row)
  const satisfiedEvidence =
    row.satisfiedEvidence === null ? tx`NULL` : jsonb(tx, row.satisfiedEvidence)
  await tx`INSERT INTO workflow_obligation
    (id,space_id,stage_record_id,step_ordinal,step_slug,floor,require_pull_request,expected_exit_code,
     expected_status,floor_deferrable,reason,session_id,created_at,satisfied_at,satisfied_step_ordinal,
     satisfied_step_slug,satisfied_evidence,abandoned_at,abandoned_reason,operator_ruling)
    VALUES (${row.id}::uuid,${spaceId}::uuid,${row.stageRecordId}::uuid,${row.stepOrdinal},${row.stepSlug},
      ${row.floor},${row.requirePullRequest},${row.expectedExitCode},${row.expectedStatus},${row.floorDeferrable},
      ${row.reason},${row.sessionId},${row.createdAt}::timestamptz,${row.satisfiedAt}::timestamptz,
      ${row.satisfiedStepOrdinal},${row.satisfiedStepSlug},${satisfiedEvidence},
      ${row.abandonedAt}::timestamptz,${row.abandonedReason},${row.operatorRuling})`
}

async function updateObligation(tx: SQL, row: Record<string, unknown>) {
  const entries = Object.entries(row).filter(([key]) => key !== 'id' && key !== 'stageRecordId')
  const sets = entries.map(([key], index) => {
    const column = recordColumnName(key)
    return `${column}=$${index + 1}${isJsonColumn(column) ? '::jsonb' : ''}`
  })
  const values = entries.map(([, value]) => value)
  const rows = (await tx.unsafe(
    `UPDATE workflow_obligation SET ${sets.join(',')} WHERE id=$${values.length + 1}::uuid AND stage_record_id=$${values.length + 2}::uuid RETURNING id::text`,
    [...values, row.id, row.stageRecordId],
  )) as Array<{ id: string }>
  if (rows.length !== 1) conflict('workflow_obligation', String(row.id), null)
}

async function deleteTexts(
  tx: SQL,
  spaceId: string,
  stageRecordId: string,
  ids: string[],
): Promise<void> {
  if (!ids.length) return
  const rows = (await tx`DELETE FROM workflow_step_text
    WHERE id IN ${tx(ids)} AND space_id=${spaceId}::uuid AND stage_record_id=${stageRecordId}::uuid
    RETURNING id::text`) as Array<{ id: string }>
  const returned = new Set(rows.map(({ id }) => id))
  const missing = ids.filter((id) => !returned.has(id))
  if (!missing.length) return
  const mismatched = (await tx`SELECT id::text FROM workflow_step_text
    WHERE id IN ${tx(missing)} AND space_id=${spaceId}::uuid FOR UPDATE`) as Array<{ id: string }>
  if (mismatched[0]) conflict('workflow_step_text', mismatched[0].id, null)
}

async function insertText(tx: SQL, spaceId: string, row: Record<string, unknown>) {
  row = maskHostedTableWrite('workflow_step_text', row)
  const existing = await existingRow(tx, 'workflow_step_text', String(row.id))
  if (existing) return assertSameInsert('workflow_step_text', String(row.id), existing, row)
  await tx`INSERT INTO workflow_step_text(id,space_id,stage_record_id,step_ordinal,step_slug,body,created_at)
    VALUES (${row.id}::uuid,${spaceId}::uuid,${row.stageRecordId}::uuid,${row.stepOrdinal},${row.stepSlug},
      ${row.body},${row.createdAt}::timestamptz)`
}

async function insertCopy(tx: SQL, spaceId: string, row: Record<string, unknown>) {
  row = maskHostedTableWrite('workflow_text_copy', row)
  const existing = await existingRow(tx, 'workflow_text_copy', String(row.id))
  if (existing) return assertSameInsert('workflow_text_copy', String(row.id), existing, row)
  await tx`INSERT INTO workflow_text_copy
    (id,space_id,workflow_text_record_id,stage_record_id,task_document_reference,copied_at)
    VALUES (${row.id}::uuid,${spaceId}::uuid,${row.workflowTextRecordId}::uuid,${row.stageRecordId}::uuid,
      ${row.taskDocumentReference},${row.copiedAt}::timestamptz)
    ON CONFLICT (workflow_text_record_id) DO NOTHING`
}

function postgresErrorChain(error: unknown): unknown[] {
  const chain: unknown[] = []
  const seen = new Set<unknown>()
  let current: unknown = error
  while (current !== null && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    chain.push(current)
    current = 'cause' in current ? current.cause : null
  }
  return chain
}

function postgresConstraint(error: unknown): string | null {
  for (const item of postgresErrorChain(error)) {
    const candidate = item as { constraint?: unknown; constraint_name?: unknown }
    for (const value of [candidate.constraint, candidate.constraint_name])
      if (typeof value === 'string' && value) return value
  }
  return null
}

function postgresBlockedRow(error: unknown): string {
  for (const item of postgresErrorChain(error)) {
    const candidate = item as { detail?: unknown }
    if (typeof candidate.detail === 'string' && candidate.detail) return candidate.detail
  }
  return error instanceof Error ? error.message : String(error)
}

function postgresSqlState(error: unknown): string | null {
  for (const item of postgresErrorChain(error)) {
    const candidate = item as { code?: unknown; errno?: unknown }
    for (const value of [candidate.errno, candidate.code]) {
      if (typeof value !== 'string' && typeof value !== 'number') continue
      const normalized = String(value).toUpperCase()
      if (/^[0-9A-Z]{5}$/.test(normalized)) return normalized
    }
  }
  return null
}

async function applyCompose(
  tx: SQL,
  input: Tenant,
  body: ComposeBody,
  jsonb: JsonBinder = bindJsonb,
): Promise<TaskFlowComposeResult> {
  const key = body.stageInsert?.workflowKey
  if (key) await reserveHostedCursor(tx, String(body.stageInsert!.projectId), key)
  const revisions: Record<string, number> = {}
  if (body.flowInsert)
    revisions[String(body.flowInsert.id)] = await insertFlow(
      tx,
      input.spaceId,
      body.requestId,
      body.flowInsert,
    )
  if (body.flowChange)
    revisions[body.flowChange.id] = await updateRevisionRow(
      tx,
      'task_flow',
      body.flowChange,
      body.requestId,
    )
  let stage: TaskFlowComposeResult['stage'] = null
  if (body.stageInsert) {
    const inserted = await insertStage(tx, input.spaceId, body.requestId, body.stageInsert, {
      jsonb,
    })
    revisions[String(body.stageInsert.id)] = inserted.revision
    stage = { id: String(body.stageInsert.id), number: inserted.number }
  }
  for (const change of body.stageChanges ?? [])
    revisions[change.id] = await updateRevisionRow(tx, 'task_flow_stage', change, body.requestId)
  return { revisions, stage }
}

async function applyImport(
  tx: SQL,
  input: Tenant,
  body: ImportBody,
  jsonb: JsonBinder = bindJsonb,
): Promise<TaskFlowImportResult> {
  const revisions: Record<string, number> = {}
  revisions[body.flow.id] = await insertFlow(
    tx,
    input.spaceId,
    body.requestId,
    body.flow,
    body.flow.revision,
  )
  const stages: TaskFlowImportResult['stages'] = []
  for (const row of body.stages) {
    if (row.flowRecordId !== body.flow.id)
      conflict('task_flow_stage', row.id, null, 'already-exists')
    const inserted = await insertStage(tx, input.spaceId, body.requestId, row, {
      revision: row.revision,
      jsonb,
    })
    revisions[row.id] = inserted.revision
    stages.push({ id: row.id, number: inserted.number })
  }
  const stageIds = new Set(body.stages.map(({ id }) => id))
  for (const row of body.obligations) {
    if (!stageIds.has(row.stageRecordId)) conflict('workflow_obligation', row.id, null)
    await insertObligation(tx, input.spaceId, row, jsonb)
  }
  for (const row of body.texts) {
    if (!stageIds.has(row.stageRecordId)) conflict('workflow_step_text', row.id, null)
    await insertText(tx, input.spaceId, row)
  }
  for (const row of body.copies) {
    if (!stageIds.has(row.stageRecordId)) conflict('workflow_text_copy', row.id, null)
    await insertCopy(tx, input.spaceId, row)
  }
  return { revisions, stages }
}

type AdoptFlowRow = {
  id: string
  task_id: string | null
  open_stage_record_id: string | null
  revision: number | string
  last_request_id: string | null
}

async function lockParentFlowForStage(tx: SQL, stageId: string): Promise<AdoptFlowRow> {
  const rows = (await tx.unsafe(
    `SELECT flow.id::text,flow.task_id::text,flow.open_stage_record_id::text,
            flow.revision,flow.last_request_id::text
     FROM task_flow flow
     JOIN task_flow_stage stage ON stage.flow_record_id=flow.id
     WHERE stage.id=$1::uuid FOR UPDATE OF flow`,
    [stageId],
  )) as AdoptFlowRow[]
  if (!rows[0]) conflict('task_flow_stage', stageId, null)
  return rows[0]
}

function assertStageChild(stageId: string, row: { id: string; stageRecordId: string }): void {
  if (row.stageRecordId !== stageId) conflict('workflow_obligation', row.id, null)
}

async function applyStageMutation(tx: SQL, input: Tenant, body: StageMutationBody) {
  const revisions: Record<string, number> = {}
  const stage = body.stage
  const flow = 'flow' in body ? body.flow : undefined
  if (!flow) await lockParentFlowForStage(tx, stage.id)
  const mutations = [
    ...(flow ? [{ table: 'task_flow' as const, mutation: flow }] : []),
    { table: 'task_flow_stage' as const, mutation: stage },
  ]
  if ((await preflightMutations(tx, mutations, body.requestId)) === 'retry') {
    for (const { mutation } of mutations) revisions[mutation.id] = mutation.expectedRevision + 1
    return { revisions }
  }
  if (flow) revisions[flow.id] = await updateRevisionRow(tx, 'task_flow', flow, body.requestId)
  revisions[stage.id] = await updateRevisionRow(tx, 'task_flow_stage', stage, body.requestId)
  if ('obligationInserts' in body)
    for (const row of body.obligationInserts ?? []) {
      assertStageChild(stage.id, row)
      await insertObligation(tx, input.spaceId, row)
    }
  if ('obligationUpdates' in body)
    for (const row of body.obligationUpdates ?? []) {
      assertStageChild(stage.id, row)
      await updateObligation(tx, row)
    }
  if ('deleteTextIds' in body)
    await deleteTexts(tx, input.spaceId, stage.id, body.deleteTextIds ?? [])
  return { revisions }
}

async function applyStageUpdates(tx: SQL, body: StageUpdateBody) {
  const revisions: Record<string, number> = {}
  if (!body.flow) for (const stage of body.stages) await lockParentFlowForStage(tx, stage.id)
  const mutations = [
    ...(body.flow ? [{ table: 'task_flow' as const, mutation: body.flow }] : []),
    ...body.stages.map((mutation) => ({ table: 'task_flow_stage' as const, mutation })),
  ]
  if ((await preflightMutations(tx, mutations, body.requestId)) === 'retry') {
    for (const { mutation } of mutations) revisions[mutation.id] = mutation.expectedRevision + 1
    return { revisions }
  }
  if (body.flow)
    revisions[body.flow.id] = await updateRevisionRow(tx, 'task_flow', body.flow, body.requestId)
  for (const stage of body.stages)
    revisions[stage.id] = await updateRevisionRow(tx, 'task_flow_stage', stage, body.requestId)
  return { revisions }
}

async function applyRepin(tx: SQL, body: RepinBody) {
  await lockParentFlowForStage(tx, body.stage.id)
  if ((await revisionDecision(tx, 'task_flow_stage', body.stage, body.requestId)) === 'retry')
    return { revisions: { [body.stage.id]: body.stage.expectedRevision + 1 } }
  const rows = (await tx.unsafe(
    `SELECT stage.number,stage.session_id,stage.state,stage.active_ordinal,
       stage.workflow_version_id::text,stage.catalogue_version_id::text,
       EXISTS(SELECT 1 FROM question q WHERE q.workflow_cursor_record_id=stage.id
         AND q.answered_at IS NULL AND q.closed_at IS NULL) has_open_workflow_question
     FROM task_flow_stage stage WHERE stage.id=$1::uuid FOR UPDATE`,
    [body.stage.id],
  )) as Array<{
    number: number | string
    session_id: string | null
    state: string
    active_ordinal: number | string
    workflow_version_id: string
    catalogue_version_id: string
    has_open_workflow_question: boolean
  }>
  const row = rows[0]
  if (!row) conflict('task_flow_stage', body.stage.id, null)
  const changed = repinWriteRefusal(
    Number(row.number),
    {
      sessionId: row.session_id,
      state: row.state,
      activeOrdinal: Number(row.active_ordinal),
      workflowVersionId: row.workflow_version_id,
      catalogueVersionId: row.catalogue_version_id,
      hasOpenWorkflowQuestion: row.has_open_workflow_question,
    },
    body.expected,
    `${PLATFORM_SLUG} workflow repin`,
  )
  if (changed) refusal(changed, `task_flow_stage.id=${body.stage.id}`, 'stale-revision')
  return {
    revisions: {
      [body.stage.id]: await updateRevisionRow(tx, 'task_flow_stage', body.stage, body.requestId),
    },
  }
}

type HandoffSourceRow = {
  session_id: string | null
  workflow: string
  mode: string
  workflow_key: string | null
  flow_record_id: string
  state: string
}

async function lockHandoffRows(tx: SQL, body: HandoffBody) {
  const flowRows = (await tx.unsafe(
    `SELECT open_stage_record_id::text FROM task_flow WHERE id=$1::uuid FOR UPDATE`,
    [body.flow.id],
  )) as Array<{ open_stage_record_id: string | null }>
  const lockedFlow = flowRows[0]
  if (!lockedFlow) conflict('task_flow', body.flow.id, null)
  const sourceRows = (await tx.unsafe(
    `SELECT session_id,workflow,mode,workflow_key,flow_record_id::text,state
     FROM task_flow_stage WHERE id=$1::uuid FOR UPDATE`,
    [body.oldStage.id],
  )) as HandoffSourceRow[]
  const source = sourceRows[0]
  if (!source) conflict('task_flow_stage', body.oldStage.id, null)
  return { lockedFlow, source }
}

async function replayHandoff(
  tx: SQL,
  input: Tenant,
  body: HandoffBody,
  mutations: Array<{ table: 'task_flow' | 'task_flow_stage'; mutation: Mutation }>,
) {
  const existingRows = (await tx.unsafe(
    `SELECT id::text,number FROM task_flow_stage
     WHERE space_id=$1::uuid AND handed_off_from_record_id=$2::uuid`,
    [input.spaceId, body.oldStage.id],
  )) as Array<{ id: string; number: number | string }>
  const existing = existingRows[0]
  if (!existing) conflict('task_flow_stage', body.oldStage.id, null)
  return {
    revisions: Object.fromEntries(
      mutations.map(({ mutation }) => [mutation.id, mutation.expectedRevision + 1]),
    ),
    stage: { id: existing.id, number: Number(existing.number) },
  }
}

async function applyHandoff(tx: SQL, input: Tenant, body: HandoffBody) {
  const { lockedFlow, source } = await lockHandoffRows(tx, body)
  const mutations = [
    { table: 'task_flow' as const, mutation: body.flow },
    { table: 'task_flow_stage' as const, mutation: { ...body.oldStage, values: {} } },
  ]
  if ((await preflightMutations(tx, mutations, body.requestId)) === 'retry')
    return replayHandoff(tx, input, body, mutations)
  const cursorLabel = `workflow ${source.workflow} for ${source.workflow_key || '<none>'}`
  const sourceRefusal = handoffSourceRefusal({
    cursorLabel,
    state: source.state,
    sourceSession: source.session_id,
    targetSession: body.newStage.sessionId,
  })
  const targetRefusal = handoffTargetRefusal({
    cursorLabel,
    sourceKey: source.workflow_key,
    targetKey: body.newStage.workflowKey,
    openStageMatches: lockedFlow.open_stage_record_id === body.oldStage.id,
  })
  if (sourceRefusal || targetRefusal)
    refusal(
      sourceRefusal ?? targetRefusal!,
      `task_flow_stage.id=${body.oldStage.id}`,
      'already-exists',
    )
  if (source.flow_record_id !== body.flow.id || body.newStage.flowRecordId !== body.flow.id)
    refusal(
      'handoff stages must belong to the same task flow; retry the current cursor',
      `task_flow.id=${body.flow.id}`,
      'already-exists',
    )
  if (body.flow.values.openStageRecordId !== body.newStage.id)
    refusal(
      'task flow open stage does not match the handoff successor; retry with the successor stage as the open stage',
      `task_flow.id=${body.flow.id}`,
      'already-exists',
    )
  if (body.newStage.handedOffFromRecordId !== body.oldStage.id)
    refusal(
      'handoff successor does not link to the source stage; retry with the source stage as handedOffFromRecordId',
      `task_flow_stage.id=${body.newStage.id}`,
      'already-exists',
    )
  const number = await allocateRecordSequence(
    tx,
    input.spaceId,
    body.newStage.projectId,
    FLOW_NUMBER_SEQUENCE,
  )
  const oldStage: Mutation = {
    ...body.oldStage,
    values: {
      state: 'done',
      closedStepNotes: workflowHandoffTrail({ ...body.trail, successorNumber: number }),
      question: null,
      updatedAt: body.trail.at,
    },
  }
  const revisions: Record<string, number> = {}
  revisions[oldStage.id] = await updateRevisionRow(tx, 'task_flow_stage', oldStage, body.requestId)
  const inserted = await insertStage(tx, input.spaceId, body.requestId, body.newStage, { number })
  revisions[body.newStage.id] = inserted.revision
  revisions[body.flow.id] = await updateRevisionRow(tx, 'task_flow', body.flow, body.requestId)
  const movedContext = maskHostedTableWrite('context_item', {
    holder_id: body.newStage.id,
    updated_at: body.newStage.updatedAt,
  })
  await tx`UPDATE context_item SET holder_id=${movedContext.holder_id},updated_at=${movedContext.updated_at}::timestamptz
    WHERE space_id=${input.spaceId}::uuid AND holder_kind='cursor' AND holder_id=${body.oldStage.id}`
  await tx`UPDATE workflow_step_text SET stage_record_id=${body.newStage.id}
    WHERE space_id=${input.spaceId}::uuid AND stage_record_id=${body.oldStage.id}`
  return { revisions, stage: { id: body.newStage.id, number: inserted.number } }
}

async function adoptTargetFlow(
  tx: SQL,
  spaceId: string,
  taskId: string,
): Promise<AdoptFlowRow | undefined> {
  const rows = (await tx.unsafe(
    `SELECT id::text,task_id::text,open_stage_record_id::text,revision,last_request_id::text
     FROM task_flow WHERE space_id=$1::uuid AND task_id=$2::uuid
     FOR UPDATE`,
    [spaceId, taskId],
  )) as AdoptFlowRow[]
  return rows[0]
}

async function openSlotHolder(tx: SQL, flow: AdoptFlowRow): Promise<OpenSlotHolder | null> {
  const recordId = flow.open_stage_record_id
  if (recordId === null) return null
  const [row] = (await tx.unsafe('SELECT state FROM task_flow_stage WHERE id=$1::uuid', [
    recordId,
  ])) as Array<{ state: string }>
  return { recordId, state: row?.state ?? null }
}

/** A closed stage joins a flow without changing whether that flow is open. */
function adoptedOpenness(body: AdoptBody, closed: boolean) {
  if (closed) return {}
  return {
    ...(body.state === undefined ? {} : { state: body.state }),
    openStageRecordId: body.stage.id,
  }
}

async function moveAdoptedStage(
  tx: SQL,
  body: AdoptBody,
  source: AdoptFlowRow,
  target: AdoptFlowRow,
  closed: boolean,
) {
  if (!closed && !openSlotAdmits(await openSlotHolder(tx, target), body.stage.id))
    refusal(
      TASK_FLOW_ADOPT_OPEN_SLOT_REFUSAL,
      `task_flow.id=${target.id}`,
      'already-exists',
      String(target.revision),
    )
  const sourceRevision = await updateRevisionRow(
    tx,
    'task_flow',
    {
      id: source.id,
      expectedRevision: Number(source.revision),
      values: {
        state: 'dropped',
        openStageRecordId: null,
        updatedMachineId: body.updatedMachineId,
        updatedAt: body.updatedAt,
      },
    },
    body.requestId,
  )
  const targetRevision = await updateRevisionRow(
    tx,
    'task_flow',
    {
      id: target.id,
      expectedRevision: Number(target.revision),
      values: {
        ...adoptedOpenness(body, closed),
        updatedMachineId: body.updatedMachineId,
        updatedAt: body.updatedAt,
      },
    },
    body.requestId,
  )
  const stageRevision = await updateRevisionRow(
    tx,
    'task_flow_stage',
    {
      ...body.stage,
      values: {
        flowRecordId: target.id,
        lastAdvancedMachineId: body.updatedMachineId,
        ...body.stageValues,
        updatedAt: body.updatedAt,
      },
    },
    body.requestId,
  )
  return {
    revisions: {
      [source.id]: sourceRevision,
      [target.id]: targetRevision,
      [body.stage.id]: stageRevision,
    },
    flowRecordId: target.id,
  }
}

async function adoptStageInPlace(tx: SQL, body: AdoptBody, source: AdoptFlowRow, closed: boolean) {
  const sourceRevision = await updateRevisionRow(
    tx,
    'task_flow',
    {
      id: source.id,
      expectedRevision: Number(source.revision),
      values: {
        taskId: body.taskId,
        ...adoptedOpenness(body, closed),
        updatedMachineId: body.updatedMachineId,
        updatedAt: body.updatedAt,
      },
    },
    body.requestId,
  )
  const stageRevision = await updateRevisionRow(
    tx,
    'task_flow_stage',
    {
      ...body.stage,
      values: {
        lastAdvancedMachineId: body.updatedMachineId,
        ...body.stageValues,
        updatedAt: body.updatedAt,
      },
    },
    body.requestId,
  )
  return {
    revisions: {
      [source.id]: sourceRevision,
      [body.stage.id]: stageRevision,
    },
    flowRecordId: source.id,
  }
}

async function reserveAdoptedCursor(tx: SQL, body: AdoptBody) {
  const [stage] = await tx`
    SELECT stage.state, stage.project_id, stage.workflow_key, flow.task_id
    FROM task_flow_stage stage JOIN task_flow flow ON flow.id=stage.flow_record_id
    WHERE stage.id=${body.stage.id}::uuid
  `
  if (!stage || stage.task_id || isClosedStageState(stage.state)) return
  const key = body.stageValues?.workflowKey ?? stage.workflow_key
  if (key) await reserveHostedCursor(tx, String(stage.project_id), key)
}

async function applyAdopt(tx: SQL, spaceId: string, body: AdoptBody) {
  await reserveAdoptedCursor(tx, body)
  const source = await lockParentFlowForStage(tx, body.stage.id)
  if (source.task_id !== null && source.task_id !== body.taskId)
    conflict('task_flow', source.id, Number(source.revision), 'already-exists')
  const target = await adoptTargetFlow(tx, spaceId, body.taskId)
  const stageDecision = await revisionDecision(
    tx,
    'task_flow_stage',
    { ...body.stage, values: body.stageValues ?? {} },
    body.requestId,
  )
  if (stageDecision === 'retry' || source.task_id === body.taskId) {
    const flow = target ?? source
    return {
      revisions: {
        [body.stage.id]:
          stageDecision === 'retry' ? body.stage.expectedRevision + 1 : body.stage.expectedRevision,
        [flow.id]: Number(flow.revision),
      },
      flowRecordId: flow.id,
    }
  }
  const [locked] = (await tx.unsafe('SELECT state FROM task_flow_stage WHERE id=$1::uuid', [
    body.stage.id,
  ])) as Array<{ state: string }>
  const closed = isClosedStageState(locked!.state)
  return target && target.id !== source.id
    ? moveAdoptedStage(tx, body, source, target, closed)
    : adoptStageInPlace(tx, body, source, closed)
}

type Applier<K extends TaskFlowIntent> = (
  tx: SQL,
  input: Tenant & TaskFlowIntentBody<K>,
  jsonb: JsonBinder,
) => Promise<TaskFlowIntentResult<K>>

const intentAppliers: { [K in TaskFlowIntent]: Applier<K> } = {
  import: (tx, input, jsonb) => applyImport(tx, input, input, jsonb),
  compose: (tx, input, jsonb) => applyCompose(tx, input, input, jsonb),
  'stage-update': (tx, input) => applyStageUpdates(tx, input),
  repin: (tx, input) => applyRepin(tx, input),
  advance: (tx, input) => applyStageMutation(tx, input, input),
  'await-ruling': (tx, input) => applyStageMutation(tx, input, input),
  abandon: (tx, input) => applyStageMutation(tx, input, input),
  handoff: (tx, input) => applyHandoff(tx, input, input),
  adopt: (tx, input) => applyAdopt(tx, input.spaceId, input),
  'attach-text': async (tx, input) => {
    for (const row of input.rows) {
      await lockParentFlowForStage(tx, row.stageRecordId)
      await tx`SELECT id FROM task_flow_stage WHERE id=${row.stageRecordId}::uuid FOR UPDATE`
    }
    for (const row of input.rows) await insertText(tx, input.spaceId, row)
    return { revisions: {} }
  },
  'delete-text': async (tx, input) => {
    await lockParentFlowForStage(tx, input.stageRecordId)
    await tx`SELECT id FROM task_flow_stage WHERE id=${input.stageRecordId}::uuid FOR UPDATE`
    await deleteTexts(tx, input.spaceId, input.stageRecordId, input.ids)
    return { revisions: {} }
  },
  'copy-text': async (tx, input) => {
    await lockParentFlowForStage(tx, input.row.stageRecordId)
    await tx`SELECT id FROM task_flow_stage WHERE id=${input.row.stageRecordId}::uuid FOR UPDATE`
    await insertCopy(tx, input.spaceId, input.row)
    return { revisions: {} }
  },
}

async function withTaskFlowTenant<T>(input: Tenant, apply: (tx: SQL) => Promise<T>): Promise<T> {
  return await recordPool(input.url).begin(async (tx) => {
    await bindTenant(tx, input)
    return apply(tx)
  })
}

export async function writeRecordTaskFlow<K extends TaskFlowIntent>(
  intent: K,
  input: Tenant & TaskFlowIntentBody<K>,
): Promise<TaskFlowIntentResult<K>> {
  try {
    return await withTaskFlowTenant(input, (tx) =>
      writeRecordTaskFlowTransaction(intent, input, tx),
    )
  } catch (error) {
    const slot = isUniqueViolation(error, 'task_flow_stage_open_slot_unique')
    const number = isUniqueViolation(error, 'task_flow_stage_project_number_unique')
    if (slot || number)
      throw new DocRevisionConflictError(
        'another open stage holds that slot and must be closed or abandoned first',
        slot
          ? 'task_flow_stage.(project_id,workflow,mode,workflow_key,instance_id)'
          : 'task_flow_stage.(project_id,number)',
        'already-exists',
        null,
      )
    const state = postgresSqlState(error)
    if (state === '23505' || state === '23503') {
      const constraint = postgresConstraint(error) ?? '<unknown>'
      throw new DocRevisionConflictError(
        `${postgresBlockedRow(error)} blocked the task-flow write`,
        `constraint=${constraint}`,
        state === '23505' ? 'already-exists' : 'stale-revision',
        null,
      )
    }
    throw error
  }
}

export function writeRecordTaskFlowTransaction<K extends TaskFlowIntent>(
  intent: K,
  input: Tenant & TaskFlowIntentBody<K>,
  tx: SQL,
  jsonb: JsonBinder = bindJsonb,
): Promise<TaskFlowIntentResult<K>> {
  return intentAppliers[intent](tx, input, jsonb)
}
