// concern: SQLite task-flow intent writes
/** Applies the hosted record's task-flow intent vocabulary to the local-only store. */

import type { Database, SQLQueryBindings } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { writeTransaction } from '../database/db.ts'
import { nextLocalLifecycleNumber } from '../database/lifecycle-number.ts'
import { isClosedStageState, isOpenStageState } from '../record/record-task-flow-contract.ts'
import { refuseLocalFlow } from '../record/record-task-flow-reservation-local.ts'
import {
  TASK_FLOW_ADOPT_OPEN_SLOT_REFUSAL,
  type TaskFlowIntentInput,
  type TaskFlowIntentResult,
  type TaskFlowLiveIntent,
  workflowHandoffTrail,
} from '../record/record-task-flow-write-contract.ts'
import { openSlotAdmits, repinWriteRefusal } from '../record/record-task-flow-write-decision.ts'
import { decideAppliedMirrorMutation } from './task-flow-decision.ts'

type Mutation = { id: string; expectedRevision: number; values: Record<string, unknown> }
type SqlRow = Record<string, SQLQueryBindings>
export type TaskFlowSqliteWriteResult<K extends TaskFlowLiveIntent> = TaskFlowIntentResult<K>

const jsonValues = new Set(['arguments', 'closedStepNotes', 'satisfiedEvidence', 'stepPlan'])

function storedValue(key: string, value: unknown): SQLQueryBindings {
  if (jsonValues.has(key) || (typeof value === 'object' && value !== null))
    return JSON.stringify(value)
  return value as SQLQueryBindings
}

export type TaskFlowStaleRowKind = 'flow' | 'stage' | 'cursor'

const REVISION_ACTION: Record<TaskFlowLiveIntent, string> = {
  compose: 'composing',
  'stage-update': 'applying a stage update',
  repin: 'being repinned',
  advance: 'advancing',
  'await-ruling': 'awaiting a ruling',
  abandon: 'being abandoned',
  handoff: 'being handed off',
  adopt: 'linking its task',
  'attach-text': 'attaching text',
  'delete-text': 'deleting text',
  'copy-text': 'copying text',
}

const ROW_SUBJECT: Record<TaskFlowStaleRowKind, string> = {
  flow: 'task flow',
  stage: 'workflow stage',
  cursor: 'workflow cursor',
}

/** Chooses a stale-write refusal solely from the declared intent and row kind. */
export function taskFlowRevisionRefusal(
  intent: TaskFlowLiveIntent,
  rowKind: TaskFlowStaleRowKind,
  identifier: string | number,
): string {
  return `${ROW_SUBJECT[rowKind]} ${identifier} changed while ${REVISION_ACTION[intent]}; rerun the command`
}

function revisionRefusal(
  database: Database,
  intent: TaskFlowLiveIntent,
  table: 'task_flow' | 'workflow_cursor',
  id: string,
): never {
  if (table === 'task_flow') throw new Error(taskFlowRevisionRefusal(intent, 'flow', id))
  const cursor = database
    .query<{ number: number }, [string]>('SELECT number FROM workflow_cursor WHERE record_id=?')
    .get(id)?.number
  throw new Error(
    taskFlowRevisionRefusal(intent, cursor === undefined ? 'stage' : 'cursor', cursor ?? id),
  )
}

function revision(database: Database, table: string, id: string): number | null {
  const query =
    table === 'task_flow'
      ? database.query<{ revision: number }, [string]>(
          'SELECT revision FROM task_flow WHERE record_id=?',
        )
      : database.query<{ revision: number }, [string]>(
          'SELECT revision FROM workflow_cursor WHERE record_id=?',
        )
  return query.get(id)?.revision ?? null
}

function applyFlowValues(database: Database, mutation: Mutation, next: number): void {
  const value = (key: string) =>
    key in mutation.values ? storedValue(key, mutation.values[key]) : null
  database
    .query(`UPDATE task_flow SET
    state=COALESCE(?,state),parent_flow_record_id=CASE WHEN ? THEN ? ELSE parent_flow_record_id END,
    open_stage_cursor_record_id=CASE WHEN ? THEN ? ELSE open_stage_cursor_record_id END,
    opening_machine_id=COALESCE(?,opening_machine_id),updated_machine_id=COALESCE(?,updated_machine_id),
    created_at=COALESCE(?,created_at),updated_at=COALESCE(?,updated_at),revision=? WHERE record_id=?`)
    .run(
      value('state'),
      'parentFlowRecordId' in mutation.values,
      value('parentFlowRecordId'),
      'openStageRecordId' in mutation.values,
      value('openStageRecordId'),
      value('openingMachineId'),
      value('updatedMachineId'),
      value('createdAt'),
      value('updatedAt'),
      next,
      mutation.id,
    )
}

function applyStageValues(database: Database, mutation: Mutation, next: number): void {
  const value = (key: string) =>
    key in mutation.values ? storedValue(key, mutation.values[key]) : null
  const nullable = (key: string) => [key in mutation.values, value(key)] as const
  const session = nullable('sessionId'),
    question = nullable('question'),
    autonomy = nullable('autonomy')
  const takeover = nullable('takenOverFromMachineId')
  database
    .query(`UPDATE workflow_cursor SET task_flow_record_id=COALESCE(?,task_flow_record_id),
    workflow_key=COALESCE(?,workflow_key),instance_id=COALESCE(?,instance_id),
    session_id=CASE WHEN ? THEN ? ELSE session_id END,args=COALESCE(?,args),ordinal=COALESCE(?,ordinal),
    step_slug=COALESCE(?,step_slug),state=COALESCE(?,state),closed=COALESCE(?,closed),
    question=CASE WHEN ? THEN ? ELSE question END,autonomy=CASE WHEN ? THEN ? ELSE autonomy END,
    enforcement=COALESCE(?,enforcement),opened_machine_id=COALESCE(?,opened_machine_id),
    taken_over_from_machine_id=CASE WHEN ? THEN ? ELSE taken_over_from_machine_id END,
    last_advanced_machine_id=COALESCE(?,last_advanced_machine_id),
    workflow_version_record_id=COALESCE(?,workflow_version_record_id),
    catalogue_version_record_id=COALESCE(?,catalogue_version_record_id),
    total_steps=COALESCE(?,total_steps),step_plan=COALESCE(?,step_plan),updated_at=COALESCE(?,updated_at),revision=?
    WHERE record_id=?`)
    .run(
      value('flowRecordId'),
      value('workflowKey'),
      value('instanceId'),
      ...session,
      value('arguments'),
      value('activeOrdinal'),
      value('activeSlug'),
      value('state'),
      value('closedStepNotes'),
      ...question,
      ...autonomy,
      value('enforcement'),
      value('openedMachineId'),
      ...takeover,
      value('lastAdvancedMachineId'),
      value('workflowVersionId'),
      value('catalogueVersionId'),
      value('totalSteps'),
      value('stepPlan'),
      value('updatedAt'),
      next,
      mutation.id,
    )
}

function updateMutation(
  database: Database,
  table: 'task_flow' | 'workflow_cursor',
  mutation: Mutation,
  intent: TaskFlowLiveIntent,
  applied: Record<string, number> | undefined,
): number {
  const next = applied?.[mutation.id] ?? mutation.expectedRevision + 1
  const current = revision(database, table, mutation.id)
  const decision = decideAppliedMirrorMutation(
    current,
    mutation.expectedRevision,
    applied?.[mutation.id],
  )
  if (decision === 'refuse') revisionRefusal(database, intent, table, mutation.id)
  if (decision !== 'apply') return next
  if (table === 'task_flow') applyFlowValues(database, mutation, next)
  else applyStageValues(database, mutation, next)
  return next
}

function insertFlow(database: Database, row: SqlRow, revisionValue: number): void {
  database
    .query(`INSERT INTO task_flow
      (record_id,task_record_id,project_record_id,parent_flow_record_id,state,open_stage_cursor_record_id,created_at,updated_at,
       opening_machine_id,updated_machine_id,revision)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(
      // @ts-expect-error The validated intent guarantees every required SQLite binding.
      row.id,
      row.taskId,
      row.projectId,
      row.parentFlowRecordId,
      row.state,
      row.openStageRecordId,
      row.createdAt,
      row.updatedAt,
      row.openingMachineId,
      row.updatedMachineId,
      revisionValue,
    )
}

type UnlinkedCursor = {
  record_id: string
  number: number
  project: string
  project_record_id: string
  task_record_id: string | null
  state: string
  created_at: string
  updated_at: string
  opened_machine_id: string | null
  last_advanced_machine_id: string | null
}

function requiredCursorMachine(value: string | null, cursor: number, role: string): string {
  if (value) return value
  throw new Error(
    `cursor ${cursor} ${role} machine is missing; run \`${PLATFORM_SLUG} machine doctor\`, then retry`,
  )
}

/** Repairs pre-task-flow keyless stages as one workflow-owned maintenance write. */
export function repairUnlinkedKeylessStagesSqlite(database: Database): number {
  const rows = database
    .query<UnlinkedCursor, []>(
      `SELECT record_id,number,project,project_record_id,task_record_id,state,created_at,updated_at,
              opened_machine_id,last_advanced_machine_id
       FROM workflow_cursor WHERE task_flow_record_id IS NULL ORDER BY project_record_id,number`,
    )
    .all()
  const keyed = rows.find((row) => row.task_record_id !== null)
  if (keyed)
    throw new Error(
      `cursor ${keyed.number} in project ${keyed.project} has a task but no task flow; ask the architect to repair that task-flow link, then sign in again`,
    )
  const unknown = rows.find((row) => !isOpenStageState(row.state) && !isClosedStageState(row.state))
  if (unknown)
    throw new Error(
      `cursor ${unknown.number} in project ${unknown.project} has unknown state ${unknown.state}; repair that workflow stage, then sign in again`,
    )
  return writeTransaction(() => {
    for (const row of rows) {
      const flowId = newRecordId()
      const open = isOpenStageState(row.state)
      insertFlow(
        database,
        {
          id: flowId,
          taskId: null,
          projectId: row.project_record_id,
          state: open ? 'open' : row.state === 'done' ? 'done' : 'dropped',
          openStageRecordId: open ? row.record_id : null,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          openingMachineId: requiredCursorMachine(row.opened_machine_id, row.number, 'opening'),
          updatedMachineId: requiredCursorMachine(
            row.last_advanced_machine_id,
            row.number,
            'updated',
          ),
        },
        1,
      )
      database
        .query(
          'UPDATE workflow_cursor SET task_flow_record_id=? WHERE record_id=? AND task_flow_record_id IS NULL',
        )
        .run(flowId, row.record_id)
    }
    return rows.length
  }, database)
}

function insertStage(
  database: Database,
  row: SqlRow,
  revisionValue: number,
  allocatedNumber?: number,
): { id: string; number: number } {
  const project = database
    .query<{ name: string }, [string]>('SELECT name FROM project WHERE record_id=?')
    .get(String(row.projectId))?.name
  if (!project)
    throw new Error(`project ${String(row.projectId)} does not exist; register it, then retry`)
  const flow = database
    .query<{ task_record_id: string | null }, [string]>(
      'SELECT task_record_id FROM task_flow WHERE record_id=?',
    )
    .get(String(row.flowRecordId))
  const number = allocatedNumber ?? nextLocalLifecycleNumber(database, String(row.projectId))
  database
    .query(`INSERT INTO workflow_cursor
      (record_id,number,project,project_record_id,workflow_slug,mode_slug,workflow_key,task_record_id,
       task_flow_record_id,instance_id,session_id,workflow_version_record_id,catalogue_version_record_id,
       args,autonomy,ordinal,step_slug,state,closed,question,total_steps,created_at,updated_at,enforcement,
       opened_machine_id,taken_over_from_machine_id,last_advanced_machine_id,handed_off_from_record_id,revision,step_plan)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(
      // @ts-expect-error The validated intent guarantees every required SQLite binding.
      row.id,
      number,
      project,
      row.projectId,
      row.workflow,
      row.mode,
      row.workflowKey,
      flow?.task_record_id ?? null,
      flow ? row.flowRecordId : null,
      row.instanceId,
      row.sessionId,
      row.workflowVersionId,
      row.catalogueVersionId,
      JSON.stringify(row.arguments),
      row.autonomy,
      row.activeOrdinal,
      row.activeSlug,
      row.state,
      JSON.stringify(row.closedStepNotes),
      row.question,
      row.totalSteps,
      row.createdAt,
      row.updatedAt,
      row.enforcement,
      row.openedMachineId,
      row.takenOverFromMachineId,
      row.lastAdvancedMachineId,
      row.handedOffFromRecordId ?? null,
      revisionValue,
      row.stepPlan ? JSON.stringify(row.stepPlan) : null,
    )
  return { id: String(row.id), number }
}

function insertObligation(database: Database, row: SqlRow): void {
  database
    .query(`INSERT INTO workflow_obligation
    (record_id,cursor_record_id,step_ordinal,step_slug,floor,require_pull_request,operator_ruling,
     expected_exit_code,expected_status,floor_deferrable,reason,session_id,created_at,satisfied_at,
     satisfied_step_ordinal,satisfied_step_slug,satisfied_evidence,abandoned_at,abandoned_reason)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(
      // @ts-expect-error The validated intent guarantees every required SQLite binding.
      row.id,
      row.stageRecordId,
      row.stepOrdinal,
      row.stepSlug,
      row.floor,
      Number(row.requirePullRequest),
      Number(row.operatorRuling),
      row.expectedExitCode,
      row.expectedStatus,
      Number(row.floorDeferrable),
      row.reason,
      row.sessionId,
      row.createdAt,
      row.satisfiedAt,
      row.satisfiedStepOrdinal,
      row.satisfiedStepSlug,
      storedValue('satisfiedEvidence', row.satisfiedEvidence),
      row.abandonedAt,
      row.abandonedReason,
    )
}

function updateObligation(database: Database, row: SqlRow): void {
  const value = (key: string) => (key in row ? storedValue(key, row[key]) : null)
  const pair = (key: string) => [key in row, value(key)] as const
  const result = database
    .query(`UPDATE workflow_obligation SET
    satisfied_at=CASE WHEN ? THEN ? ELSE satisfied_at END,
    satisfied_step_ordinal=CASE WHEN ? THEN ? ELSE satisfied_step_ordinal END,
    satisfied_step_slug=CASE WHEN ? THEN ? ELSE satisfied_step_slug END,
    satisfied_evidence=CASE WHEN ? THEN ? ELSE satisfied_evidence END,
    abandoned_at=CASE WHEN ? THEN ? ELSE abandoned_at END,
    abandoned_reason=CASE WHEN ? THEN ? ELSE abandoned_reason END
    WHERE record_id=? AND cursor_record_id=?`)
    .run(
      // @ts-expect-error The validated intent guarantees every required SQLite binding.
      ...pair('satisfiedAt'),
      ...pair('satisfiedStepOrdinal'),
      ...pair('satisfiedStepSlug'),
      ...pair('satisfiedEvidence'),
      ...pair('abandonedAt'),
      ...pair('abandonedReason'),
      row.id,
      row.stageRecordId,
    )
  if (result.changes !== 1)
    throw new Error(`workflow obligation ${String(row.id)} changed; rerun the command`)
}

function deleteTexts(database: Database, stageRecordId: string, ids: readonly string[]): void {
  const remove = database.query(
    'DELETE FROM workflow_step_text WHERE record_id=? AND cursor_record_id=?',
  )
  for (const id of ids) remove.run(id, stageRecordId)
}

function applyStageMutation(
  database: Database,
  intent: 'advance' | 'await-ruling' | 'abandon',
  body: SqlRow,
  revisions: Record<string, number> | undefined,
): { revisions: Record<string, number> } {
  const result: Record<string, number> = {}
  const flow = body.flow as Mutation | undefined
  const stage = body.stage as unknown as Mutation
  if (flow) result[flow.id] = updateMutation(database, 'task_flow', flow, intent, revisions)
  result[stage.id] = updateMutation(database, 'workflow_cursor', stage, intent, revisions)
  for (const row of (body.obligationInserts as SqlRow[] | undefined) ?? [])
    insertObligation(database, row)
  for (const row of (body.obligationUpdates as SqlRow[] | undefined) ?? [])
    updateObligation(database, row)
  deleteTexts(database, stage.id, (body.deleteTextIds as string[] | undefined) ?? [])
  return { revisions: result }
}

type AdoptedFlow = { record_id: string; revision: number }

function flowOfStage(database: Database, stageId: string): AdoptedFlow | null {
  return database
    .query<AdoptedFlow, [string]>(
      `SELECT f.record_id,f.revision FROM task_flow f JOIN workflow_cursor c
     ON c.task_flow_record_id=f.record_id WHERE c.record_id=?`,
    )
    .get(stageId)
}

function createFlowForStage(
  database: Database,
  stageId: string,
  openStageRecordId: string | null,
  body: SqlRow,
  applied: { revisions: Record<string, number>; flowRecordId: string } | undefined,
): AdoptedFlow {
  const project = database
    .query<{ project_record_id: string }, [string]>(
      'SELECT project_record_id FROM workflow_cursor WHERE record_id=?',
    )
    .get(stageId)!
  const flowRecordId = applied?.flowRecordId ?? newRecordId()
  const flowRevision = applied?.revisions[flowRecordId] ?? 1
  insertFlow(
    database,
    {
      id: flowRecordId,
      taskId: body.taskId ?? null,
      parentFlowRecordId: null,
      projectId: project.project_record_id,
      state: body.state ?? 'open',
      openStageRecordId,
      createdAt: body.updatedAt ?? null,
      updatedAt: body.updatedAt ?? null,
      openingMachineId: body.updatedMachineId ?? null,
      updatedMachineId: body.updatedMachineId ?? null,
    },
    flowRevision,
  )
  return { record_id: flowRecordId, revision: flowRevision }
}

/** Refuses as the hosted applier does; a mirrored write was already admitted there. */
function refuseHeldOpenSlot(
  database: Database,
  target: { record_id: string; open_stage_cursor_record_id: string | null } | null,
  source: AdoptedFlow | null,
  stageId: string,
): void {
  if (!target || target.record_id === source?.record_id) return
  const recordId = target.open_stage_cursor_record_id
  const holder =
    recordId === null
      ? null
      : {
          recordId,
          state:
            database
              .query<{ state: string }, [string]>(
                'SELECT state FROM workflow_cursor WHERE record_id=?',
              )
              .get(recordId)?.state ?? null,
        }
  if (!openSlotAdmits(holder, stageId)) throw new Error(TASK_FLOW_ADOPT_OPEN_SLOT_REFUSAL)
}

function applyAdopt(
  database: Database,
  body: SqlRow,
  applied: { revisions: Record<string, number>; flowRecordId: string } | undefined,
) {
  const stage = body.stage as { id: string; expectedRevision: number }
  const stageDecision = decideAppliedMirrorMutation(
    revision(database, 'workflow_cursor', stage.id),
    stage.expectedRevision,
    applied?.revisions[stage.id],
  )
  if (stageDecision === 'refuse') revisionRefusal(database, 'adopt', 'workflow_cursor', stage.id)
  if (stageDecision !== 'apply')
    return {
      revisions: applied!.revisions,
      flowRecordId: applied!.flowRecordId,
    }
  const { state, project_record_id, workflow_key } = database
    .query<{ state: string; project_record_id: string; workflow_key: string }, [string]>(
      'SELECT state, project_record_id, workflow_key FROM workflow_cursor WHERE record_id=?',
    )
    .get(stage.id)!
  const openStageRecordId = isClosedStageState(state) ? null : stage.id
  const key = (body.stageValues as SqlRow | undefined)?.workflowKey ?? workflow_key
  if (!applied && openStageRecordId && key)
    refuseLocalFlow(database, project_record_id, String(key))
  const source = flowOfStage(database, stage.id)
  const target = database
    .query<
      { record_id: string; revision: number; open_stage_cursor_record_id: string | null },
      [string]
    >('SELECT record_id,revision,open_stage_cursor_record_id FROM task_flow WHERE task_record_id=?')
    .get(String(body.taskId))
  if (!applied && openStageRecordId) refuseHeldOpenSlot(database, target, source, openStageRecordId)
  const flow =
    target ?? source ?? createFlowForStage(database, stage.id, openStageRecordId, body, applied)
  const flowRecordId = applied?.flowRecordId ?? flow.record_id
  const revisions = applied?.revisions ?? {}
  if (source && source.record_id !== flow.record_id)
    database
      .query(
        "UPDATE task_flow SET state='dropped',open_stage_cursor_record_id=NULL,updated_machine_id=?,updated_at=?,revision=? WHERE record_id=?",
      )
      .run(
        // @ts-expect-error The validated intent guarantees every required SQLite binding.
        body.updatedMachineId,
        body.updatedAt,
        revisions[source.record_id] ?? source.revision + 1,
        source.record_id,
      )
  // A null open stage leaves the slot as it stands: a closed stage never claims it.
  database
    .query(
      'UPDATE task_flow SET task_record_id=?,open_stage_cursor_record_id=COALESCE(?,open_stage_cursor_record_id),updated_machine_id=?,updated_at=?,revision=? WHERE record_id=?',
    )
    .run(
      // @ts-expect-error The validated intent guarantees every required SQLite binding.
      body.taskId,
      openStageRecordId,
      body.updatedMachineId,
      body.updatedAt,
      revisions[flow.record_id] ?? flow.revision + 1,
      flow.record_id,
    )
  const stageRevision = revisions[stage.id] ?? stage.expectedRevision + 1
  const stageValues = (body.stageValues as SqlRow | undefined) ?? {}
  database
    .query(
      `UPDATE workflow_cursor SET task_record_id=?,task_flow_record_id=?,
       workflow_key=COALESCE(?,workflow_key),args=COALESCE(?,args),
       last_advanced_machine_id=?,updated_at=?,revision=? WHERE record_id=?`,
    )
    .run(
      body.taskId ?? null,
      flowRecordId,
      stageValues.workflowKey ?? null,
      stageValues.arguments === undefined ? null : JSON.stringify(stageValues.arguments),
      body.updatedMachineId ?? null,
      body.updatedAt ?? null,
      stageRevision,
      stage.id,
    )
  return {
    revisions: {
      ...revisions,
      [stage.id]: stageRevision,
      [flowRecordId]: revisions[flowRecordId] ?? flow.revision + 1,
    },
    flowRecordId,
  }
}

function writeCompose(
  database: Database,
  body: SqlRow,
  applied: TaskFlowIntentResult<'compose'> | null | undefined,
): TaskFlowIntentResult<'compose'> {
  const revisions = applied?.revisions
  const result: Record<string, number> = {}
  const appliedCompose = applied as
    | { revisions: Record<string, number>; stage: { id: string; number: number } | null }
    | null
    | undefined
  const payloadStage = body.stageInsert as SqlRow | undefined
  if (!applied && payloadStage?.workflowKey)
    refuseLocalFlow(database, String(payloadStage.projectId), String(payloadStage.workflowKey))
  const stageId = appliedCompose?.stage?.id ?? (payloadStage ? String(payloadStage.id) : null)
  const appliedFlowId = appliedCompose
    ? Object.keys(appliedCompose.revisions).find((id) => id !== stageId)
    : undefined
  const keepsLocalFlow = Boolean(payloadStage?.workflowKey)
  const rawFlowInsert = keepsLocalFlow ? (body.flowInsert as SqlRow | undefined) : undefined
  const flowInsert: SqlRow | undefined = rawFlowInsert
    ? ({
        ...rawFlowInsert,
        id: appliedFlowId ?? rawFlowInsert.id,
        openStageRecordId: stageId ?? rawFlowInsert.openStageRecordId,
      } as unknown as SqlRow)
    : undefined
  let stage: { id: string; number: number } | null = null
  if (payloadStage) {
    const row = {
      ...payloadStage,
      id: stageId,
      flowRecordId: keepsLocalFlow ? (appliedFlowId ?? payloadStage.flowRecordId) : null,
    } as unknown as SqlRow
    const next = revisions?.[String(row.id)] ?? 1
    stage = insertStage(database, row, next)
    result[String(row.id)] = next
  }
  // Keyless compose keeps today's flow-less local shape; legacy backfill owns the taskless insert path.
  if (flowInsert?.taskId != null) {
    const next = revisions?.[String(flowInsert.id)] ?? 1
    insertFlow(database, flowInsert, next)
    result[String(flowInsert.id)] = next
    if (stage)
      database
        .query(
          'UPDATE workflow_cursor SET task_record_id=?,task_flow_record_id=? WHERE record_id=?',
        )
        // @ts-expect-error The validated intent guarantees every required SQLite binding.
        .run(flowInsert.taskId, flowInsert.id, stage.id)
  }
  const flowChange = keepsLocalFlow ? (body.flowChange as Mutation | undefined) : undefined
  if (flowChange)
    result[flowChange.id] = updateMutation(database, 'task_flow', flowChange, 'compose', revisions)
  for (const change of (body.stageChanges as Mutation[] | undefined) ?? [])
    result[change.id] = updateMutation(database, 'workflow_cursor', change, 'compose', revisions)
  return { revisions: result, stage }
}

function writeStageUpdate(database: Database, body: SqlRow, revisions?: Record<string, number>) {
  const result: Record<string, number> = {}
  const flow = body.flow as Mutation | undefined
  if (flow) result[flow.id] = updateMutation(database, 'task_flow', flow, 'stage-update', revisions)
  for (const stage of body.stages as unknown as Mutation[])
    result[stage.id] = updateMutation(database, 'workflow_cursor', stage, 'stage-update', revisions)
  return { revisions: result }
}

function writeRepin(database: Database, body: SqlRow, revisions?: Record<string, number>) {
  const stage = body.stage as unknown as Mutation
  const expected = body.expected as unknown as {
    sessionId: string | null
    state: string
    activeOrdinal: number
    workflowVersionId: string
    catalogueVersionId: string
  }
  const appliedRevision = revisions?.[stage.id]
  const currentRevision = revision(database, 'workflow_cursor', stage.id)
  if (
    !(
      appliedRevision !== undefined &&
      currentRevision !== null &&
      currentRevision >= appliedRevision
    )
  ) {
    const row = database
      .query<
        {
          number: number
          session_id: string | null
          state: string
          ordinal: number
          workflow_version_record_id: string
          catalogue_version_record_id: string
          has_open_workflow_question: number
        },
        [string]
      >(
        `SELECT c.number,c.session_id,c.state,c.ordinal,c.workflow_version_record_id,
          c.catalogue_version_record_id,EXISTS(SELECT 1 FROM question q
            WHERE q.workflow_cursor_record_id=c.record_id
              AND q.answered_at IS NULL AND q.closed_at IS NULL) has_open_workflow_question
         FROM workflow_cursor c WHERE c.record_id=?`,
      )
      .get(stage.id)
    if (!row) revisionRefusal(database, 'repin', 'workflow_cursor', stage.id)
    const changed = repinWriteRefusal(
      row.number,
      {
        sessionId: row.session_id,
        state: row.state,
        activeOrdinal: row.ordinal,
        workflowVersionId: row.workflow_version_record_id,
        catalogueVersionId: row.catalogue_version_record_id,
        hasOpenWorkflowQuestion: row.has_open_workflow_question === 1,
      },
      expected,
      `${PLATFORM_SLUG} workflow repin`,
    )
    if (changed) throw new Error(changed)
  }
  return {
    revisions: {
      [stage.id]: updateMutation(database, 'workflow_cursor', stage, 'repin', revisions),
    },
  }
}

function writeHandoff(
  database: Database,
  body: SqlRow,
  applied: TaskFlowIntentResult<'handoff'> | null | undefined,
) {
  const flow = body.flow as unknown as Mutation
  const oldReference = body.oldStage as unknown as { id: string; expectedRevision: number }
  const newStage = body.newStage as unknown as SqlRow
  const revisions = applied?.revisions
  const result: Record<string, number> = {}
  if (flow.values.openStageRecordId !== newStage.id)
    throw new Error(
      'task flow open stage does not match the handoff successor; retry with the successor stage as the open stage',
    )
  if (newStage.handedOffFromRecordId !== oldReference.id)
    throw new Error(
      'handoff successor does not link to the source stage; retry with the source stage as handedOffFromRecordId',
    )
  const stageId = applied?.stage?.id ?? String(newStage.id)
  const number = nextLocalLifecycleNumber(database, String(newStage.projectId))
  const trail = body.trail as unknown as Parameters<typeof workflowHandoffTrail>[0]
  const oldStage: Mutation = {
    ...oldReference,
    values: {
      state: 'done',
      closedStepNotes: workflowHandoffTrail({ ...trail, successorNumber: number }),
      question: null,
      updatedAt: trail.at,
    },
  }
  result[oldStage.id] = updateMutation(database, 'workflow_cursor', oldStage, 'handoff', revisions)
  const inserted = insertStage(
    database,
    { ...newStage, id: stageId },
    revisions?.[stageId] ?? 1,
    number,
  )
  result[inserted.id] = revisions?.[inserted.id] ?? 1
  result[flow.id] = updateMutation(
    database,
    'task_flow',
    applied ? { ...flow, values: { ...flow.values, openStageRecordId: stageId } } : flow,
    'handoff',
    revisions,
  )
  database
    .query(
      "UPDATE context_item SET holder_id=?,updated_at=? WHERE holder_kind='cursor' AND holder_id=?",
    )
    .run(stageId, newStage.updatedAt as SQLQueryBindings, oldReference.id)
  database
    .query('UPDATE workflow_step_text SET cursor_record_id=? WHERE cursor_record_id=?')
    .run(stageId, oldReference.id)
  return { revisions: result, stage: { id: inserted.id, number: inserted.number } }
}

function writeTextIntent(
  database: Database,
  intent: 'attach-text' | 'delete-text' | 'copy-text',
  body: SqlRow,
) {
  if (intent === 'attach-text') {
    for (const row of body.rows as unknown as SqlRow[])
      database
        .query(
          'INSERT INTO workflow_step_text(record_id,cursor_record_id,step_ordinal,step_slug,body,created_at) VALUES (?,?,?,?,?,?)',
        )
        // @ts-expect-error The validated intent guarantees every required SQLite binding.
        .run(row.id, row.stageRecordId, row.stepOrdinal, row.stepSlug, row.body, row.createdAt)
  } else if (intent === 'delete-text')
    deleteTexts(database, String(body.stageRecordId), body.ids as unknown as string[])
  else {
    const row = body.row as SqlRow
    database
      .query(`INSERT OR IGNORE INTO workflow_text_copy
      (record_id,workflow_text_record_id,cursor_record_id,task_document_reference,copied_at) VALUES (?,?,?,?,?)`)
      .run(
        // @ts-expect-error The validated intent guarantees every required SQLite binding.
        row.id,
        row.workflowTextRecordId,
        row.stageRecordId,
        row.taskDocumentReference,
        row.copiedAt,
      )
  }
  return { revisions: {} }
}

export function writeSqliteTaskFlow<K extends TaskFlowLiveIntent>(
  database: Database,
  intent: K,
  payload: TaskFlowIntentInput<K>,
  applied?: TaskFlowIntentResult<K> | null,
): TaskFlowSqliteWriteResult<K> {
  const body = payload as unknown as SqlRow
  const revisions = (applied as { revisions: Record<string, number> } | null | undefined)?.revisions
  if (intent === 'compose')
    return writeCompose(
      database,
      body,
      applied as TaskFlowIntentResult<'compose'> | null,
    ) as unknown as TaskFlowSqliteWriteResult<K>
  if (intent === 'stage-update')
    return writeStageUpdate(database, body, revisions) as unknown as TaskFlowSqliteWriteResult<K>
  if (intent === 'repin')
    return writeRepin(database, body, revisions) as unknown as TaskFlowSqliteWriteResult<K>
  if (intent === 'advance' || intent === 'await-ruling' || intent === 'abandon')
    return applyStageMutation(
      database,
      intent,
      body,
      revisions,
    ) as unknown as TaskFlowSqliteWriteResult<K>
  if (intent === 'handoff')
    return writeHandoff(
      database,
      body,
      applied as TaskFlowIntentResult<'handoff'> | null,
    ) as TaskFlowSqliteWriteResult<K>
  if (intent === 'adopt')
    return applyAdopt(
      database,
      body,
      applied as { revisions: Record<string, number>; flowRecordId: string } | undefined,
    ) as TaskFlowSqliteWriteResult<K>
  return writeTextIntent(
    database,
    intent as 'attach-text' | 'delete-text' | 'copy-text',
    body,
  ) as TaskFlowSqliteWriteResult<K>
}
