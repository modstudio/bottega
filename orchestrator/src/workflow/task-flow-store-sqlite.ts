// concern: SQLite task flow persistence
/** Carries the local task-flow SQL behind the task-flow store ports. */

import type { Database } from 'bun:sqlite'
import { writeTransaction } from '../database/db.ts'
import { openQuestionsForCursors } from '../question-store/question-store-read.ts'
import * as questions from '../question-store/question-store-sqlite-reads.ts'
import {
  TASK_FLOW_CLOSED_STAGE_STATES_SQL,
  TASK_FLOW_OPEN_STAGE_STATES,
  TASK_FLOW_OPEN_STAGE_STATES_SQL,
  type TaskFlowStageState,
} from '../record/record-task-flow-contract.ts'
import type {
  TaskFlowIntentResult,
  TaskFlowLiveIntent,
} from '../record/record-task-flow-write-contract.ts'
import type { TaskFlowLocalReadMethod, TaskFlowWriteMethod } from './task-flow-store-methods.ts'
import {
  type TaskFlowSqliteWriteResult,
  writeSqliteTaskFlow,
} from './task-flow-store-sqlite-write.ts'
import type {
  TaskFlowCloseOutStageRow,
  TaskFlowCursorLifecycleRow,
  TaskFlowCursorWorkRow,
  TaskFlowInboxQuestionRow,
  TaskFlowIntentInput,
  TaskFlowKeylessSessionCursorRow,
  TaskFlowLinkedTaskReferenceRow,
  TaskFlowListedStageRow,
  TaskFlowObligationRow,
  TaskFlowOpenObligationRow,
  TaskFlowOpenSessionStageRow,
  TaskFlowOpenStageWorktreeRow,
  TaskFlowOverturnRulingRow,
  TaskFlowPendingTaskLinkRow,
  TaskFlowProjectionRow,
  TaskFlowQuestionCloseRow,
  TaskFlowRulingFileRow,
  TaskFlowRulingRow,
  TaskFlowStageCursorRow,
  TaskFlowStageListInput,
  TaskFlowStageSummaryRow,
  TaskFlowTaskLinkStageRow,
  TaskFlowTaskRulingRow,
  TaskFlowTextBodyRow,
  TaskFlowTextCopyRow,
  TaskFlowTextRow,
  TaskFlowWaitingQuestionRow,
} from './task-flow-store-types.ts'

const STAGE_COLUMNS =
  'cursor.number id,cursor.record_id,cursor.project,cursor.workflow_slug,cursor.mode_slug,cursor.workflow_key,cursor.task_record_id,cursor.task_flow_record_id,cursor.instance_id,cursor.session_id,cursor.ordinal,cursor.step_slug,cursor.state,cursor.workflow_version_record_id,cursor.catalogue_version_record_id,(SELECT n FROM workflow_version WHERE record_id=cursor.workflow_version_record_id) workflow_version,(SELECT n FROM step_catalogue_version WHERE record_id=cursor.catalogue_version_record_id) catalogue_version,cursor.args,cursor.autonomy,cursor.closed,cursor.question,cursor.total_steps,cursor.created_at,cursor.updated_at,cursor.enforcement,cursor.opened_machine_id,cursor.taken_over_from_machine_id,cursor.last_advanced_machine_id,cursor.revision,cursor.handed_off_from_record_id,cursor.step_plan'

const LISTED_STAGE_COLUMNS = `${STAGE_COLUMNS},(SELECT COUNT(*) FROM workflow_cursor stage WHERE stage.task_flow_record_id=cursor.task_flow_record_id AND stage.state NOT IN (${TASK_FLOW_CLOSED_STAGE_STATES_SQL})) open_stage_count,(SELECT parent_flow_record_id FROM task_flow WHERE record_id=cursor.task_flow_record_id) parent_flow_record_id`

const WORKFLOW_OBLIGATION_FLOOR_COLUMNS = `record_id AS id, floor, require_pull_request,
  operator_ruling, expected_exit_code, expected_status, floor_deferrable,
  (SELECT number FROM workflow_cursor WHERE workflow_cursor.record_id=workflow_obligation.cursor_record_id) AS cursor_number,
  (SELECT project FROM workflow_cursor WHERE workflow_cursor.record_id=workflow_obligation.cursor_record_id) AS cursor_project`

class SqliteTaskFlowStore {
  private readonly database: Database
  private readonly guardLocalReads: boolean

  constructor(database: Database, guardLocalReads = false) {
    this.database = database
    this.guardLocalReads = guardLocalReads
  }

  private assertLocalRead(method: TaskFlowLocalReadMethod): void {
    if (this.guardLocalReads && !this.database.inTransaction)
      throw new Error(
        `${method} requires a transaction; use taskFlowReadStore outside a transaction`,
      )
  }

  write<K extends TaskFlowLiveIntent>(
    intent: K,
    payload: TaskFlowIntentInput<K>,
    applied?: TaskFlowIntentResult<K> | null,
  ): TaskFlowSqliteWriteResult<K> {
    return writeTransaction(() => {
      if (intent === 'compose') {
        const stage = (payload as TaskFlowIntentInput<'compose'>).stageInsert
        if (stage?.workflowKey && stage.instanceId === '')
          this.retireStageIdentity({
            project: this.database
              .query<{ name: string }, [string]>('SELECT name FROM project WHERE record_id=?')
              .get(stage.projectId)!.name,
            workflow: stage.workflow,
            mode: stage.mode,
            key: stage.workflowKey,
            exceptRecordId: stage.id,
          })
      }
      return writeSqliteTaskFlow(this.database, intent, payload, applied) as unknown as {
        readonly then?: undefined
      }
    }, this.database) as TaskFlowSqliteWriteResult<K>
  }

  retireStageIdentity(input: {
    project: string
    workflow: string
    mode: string
    key: string
    exceptRecordId: string | null
  }): void {
    this.database
      .query(
        `UPDATE workflow_cursor SET instance_id=instance_id || '#' || number
         WHERE project_record_id=(SELECT record_id FROM project WHERE name=?)
           AND workflow_slug=? AND mode_slug=? AND workflow_key=? AND instance_id=''
           AND (? IS NULL OR record_id<>?)
           AND state IN (${TASK_FLOW_CLOSED_STAGE_STATES_SQL})`,
      )
      .run(
        input.project,
        input.workflow,
        input.mode,
        input.key,
        input.exceptRecordId,
        input.exceptRecordId,
      )
  }

  openStageForTask(taskRecordId: string): TaskFlowStageCursorRow | null {
    this.assertLocalRead('openStageForTask')
    return this.database
      .query<TaskFlowStageCursorRow, [string]>(
        `SELECT ${STAGE_COLUMNS}
         FROM task_flow flow JOIN workflow_cursor cursor
         ON cursor.record_id=flow.open_stage_cursor_record_id WHERE flow.task_record_id=?`,
      )
      .get(taskRecordId)
  }

  cacheAdoptedFlow(input: {
    project: string
    taskRecordId: string
    cursorRecordId: string
    flowRecordId: string
    flowRevision: number
    stageRevision: number
    state: string | null
    at: string
    machineId: string
  }): void {
    writeTransaction(() => {
      this.database
        .query(
          `INSERT INTO task_flow
         (record_id,task_record_id,project_record_id,state,open_stage_cursor_record_id,
          created_at,updated_at,opening_machine_id,updated_machine_id,revision)
         VALUES (?,?,(SELECT record_id FROM project WHERE name=?),COALESCE(?,'open'),?,?,?,?,?,?)
         ON CONFLICT(task_record_id) DO UPDATE SET
         state=COALESCE(excluded.state,task_flow.state),
         open_stage_cursor_record_id=excluded.open_stage_cursor_record_id,
         updated_at=excluded.updated_at,updated_machine_id=excluded.updated_machine_id,
         revision=excluded.revision`,
        )
        .run(
          input.flowRecordId,
          input.taskRecordId,
          input.project,
          input.state,
          input.cursorRecordId,
          input.at,
          input.at,
          input.machineId,
          input.machineId,
          input.flowRevision,
        )
      this.database
        .query(
          `UPDATE workflow_cursor SET task_record_id=?,task_flow_record_id=?,revision=?
         WHERE record_id=?`,
        )
        .run(input.taskRecordId, input.flowRecordId, input.stageRevision, input.cursorRecordId)
    }, this.database)
  }

  flowProjectionForTask(taskRecordId: string): TaskFlowProjectionRow | null {
    this.assertLocalRead('flowProjectionForTask')
    return this.database
      .query<TaskFlowProjectionRow, [string]>(
        'SELECT record_id,open_stage_cursor_record_id FROM task_flow WHERE task_record_id=?',
      )
      .get(taskRecordId)
  }

  stageByHandle(project: string | undefined, cursor: number): TaskFlowStageCursorRow | null {
    if (!project)
      throw new Error(`workflow cursor ${cursor} needs a project; pass --project <PROJECT>`)
    return this.database
      .query<TaskFlowStageCursorRow, [string, number]>(
        `SELECT ${LISTED_STAGE_COLUMNS} FROM workflow_cursor cursor
         WHERE cursor.project_record_id=(SELECT record_id FROM project WHERE name=?)
           AND cursor.number=?`,
      )
      .get(project, cursor)
  }

  stageByRecordId(recordId: string): TaskFlowStageCursorRow | null {
    this.assertLocalRead('stageByRecordId')
    return this.database
      .query<TaskFlowStageCursorRow, [string]>(
        `SELECT ${LISTED_STAGE_COLUMNS} FROM workflow_cursor cursor WHERE cursor.record_id=?`,
      )
      .get(recordId)
  }

  private openObligationRows(
    recordIds: readonly string[],
  ): Array<TaskFlowOpenObligationRow & { cursor_record_id: string }> {
    if (!recordIds.length) return []
    const placeholders = recordIds.map(() => '?').join(',')
    return this.database
      .query<TaskFlowOpenObligationRow & { cursor_record_id: string }, string[]>(
        `SELECT ${WORKFLOW_OBLIGATION_FLOOR_COLUMNS},cursor_record_id,
                step_ordinal AS stepOrdinal,step_slug AS stepSlug
         FROM workflow_obligation
         WHERE cursor_record_id IN (${placeholders})
           AND satisfied_at IS NULL AND abandoned_at IS NULL ORDER BY rowid`,
      )
      .all(...recordIds)
  }

  stageSummaries(recordIds: readonly string[]): TaskFlowStageSummaryRow[] {
    if (!recordIds.length) return []
    const placeholders = recordIds.map(() => '?').join(',')
    const stages = this.database
      .query<TaskFlowStageCursorRow, string[]>(
        `SELECT ${LISTED_STAGE_COLUMNS} FROM workflow_cursor cursor
         WHERE cursor.record_id IN (${placeholders})`,
      )
      .all(...recordIds)
    const obligations = this.openObligationRows(recordIds)
    return stages.map((stage) => ({
      stage,
      obligations: obligations.filter((row) => row.cursor_record_id === stage.record_id),
    }))
  }

  latestStageForTask(input: {
    project: string
    workflow: string
    mode: string
    taskRecordId: string
  }): TaskFlowStageCursorRow | null {
    return this.database
      .query<TaskFlowStageCursorRow, [string, string, string, string]>(
        `SELECT ${LISTED_STAGE_COLUMNS} FROM workflow_cursor cursor
         WHERE cursor.project_record_id=(SELECT record_id FROM project WHERE name=?)
           AND cursor.workflow_slug=? AND cursor.mode_slug=? AND cursor.task_record_id=?
           AND cursor.instance_id='' ORDER BY cursor.number DESC LIMIT 1`,
      )
      .get(input.project, input.workflow, input.mode, input.taskRecordId)
  }

  openKeylessStages(input: {
    project: string
    workflow: string
    mode: string
    sessionId: string
    untouched: boolean
  }): TaskFlowStageCursorRow[] {
    const rows = this.database
      .query<TaskFlowStageCursorRow, [string, string, string, string]>(
        `SELECT ${LISTED_STAGE_COLUMNS} FROM workflow_cursor cursor
         WHERE cursor.project_record_id=(SELECT record_id FROM project WHERE name=?)
           AND cursor.workflow_slug=? AND cursor.mode_slug=? AND cursor.workflow_key=''
           AND cursor.session_id=? AND cursor.state NOT IN (${TASK_FLOW_CLOSED_STAGE_STATES_SQL})
           ${input.untouched ? 'AND cursor.ordinal=0 ' : ''}ORDER BY cursor.number`,
      )
      .all(input.project, input.workflow, input.mode, input.sessionId)
    return rows
  }

  activeStageModes(input: {
    project: string
    workflow: string
    taskRecordId: string | null
    key: string
    sessionId: string
  }): Array<{ mode_slug: string }> {
    return input.key
      ? this.database
          .query<{ mode_slug: string }, [string, string, string | null, string]>(
            `SELECT DISTINCT mode_slug FROM workflow_cursor
             WHERE project_record_id=(SELECT record_id FROM project WHERE name=?)
               AND workflow_slug=? AND (task_record_id=? OR workflow_key=?)
               AND instance_id=''
               AND state NOT IN (${TASK_FLOW_CLOSED_STAGE_STATES_SQL}) ORDER BY mode_slug`,
          )
          .all(input.project, input.workflow, input.taskRecordId, input.key)
      : this.database
          .query<{ mode_slug: string }, [string, string, string]>(
            `SELECT DISTINCT mode_slug FROM workflow_cursor
             WHERE project_record_id=(SELECT record_id FROM project WHERE name=?)
               AND workflow_slug=? AND workflow_key=''
               AND session_id=?
               AND state NOT IN (${TASK_FLOW_CLOSED_STAGE_STATES_SQL}) ORDER BY mode_slug`,
          )
          .all(input.project, input.workflow, input.sessionId)
  }

  listStages(input: TaskFlowStageListInput<TaskFlowStageState>): TaskFlowListedStageRow[] {
    const clauses = [`cursor.state IN (${input.states.map(() => '?').join(',')})`]
    const values: string[] = [...input.states]
    if (input.project) {
      clauses.push('cursor.project_record_id=(SELECT record_id FROM project WHERE name=?)')
      values.push(input.project)
    }
    if (input.sessionId) {
      clauses.push('cursor.session_id=?')
      values.push(input.sessionId)
    }
    if (input.workflowKeys) {
      if (input.workflowKeys.length === 0) return []
      clauses.push(`cursor.workflow_key IN (${input.workflowKeys.map(() => '?').join(',')})`)
      values.push(...input.workflowKeys)
    }
    const columns =
      input.view === 'summary'
        ? LISTED_STAGE_COLUMNS.replace('cursor.autonomy', 'NULL autonomy').replace(
            'cursor.closed',
            "'[]' closed",
          )
        : LISTED_STAGE_COLUMNS
    return this.database
      .query<TaskFlowListedStageRow, string[]>(
        `SELECT ${columns},NULL question_number
         FROM workflow_cursor cursor WHERE ${clauses.join(' AND ')}
         ORDER BY cursor.updated_at,cursor.number`,
      )
      .all(...values)
  }

  keyedStageHistory(input: { since: string }): TaskFlowStageCursorRow[] {
    return this.database
      .query<TaskFlowStageCursorRow, [string]>(
        `SELECT ${STAGE_COLUMNS}
         FROM workflow_cursor cursor
         WHERE cursor.workflow_key<>''
           AND (cursor.state NOT IN (${TASK_FLOW_CLOSED_STAGE_STATES_SQL}) OR cursor.updated_at>=?)
         ORDER BY cursor.created_at,cursor.number`,
      )
      .all(input.since)
  }

  openStageWorktrees(): TaskFlowOpenStageWorktreeRow[] {
    return this.database
      .query<TaskFlowOpenStageWorktreeRow, []>(
        `SELECT record_id,number,workflow_slug workflow,project,args,closed,revision
         FROM workflow_cursor
         WHERE state NOT IN (${TASK_FLOW_CLOSED_STAGE_STATES_SQL})
         ORDER BY project,number`,
      )
      .all()
  }

  activeStageAutonomy(project: string, taskRecordId: string): Array<{ autonomy: string | null }> {
    return this.database
      .query<{ autonomy: string | null }, [string, string]>(
        `SELECT autonomy FROM workflow_cursor
         WHERE project_record_id=(SELECT record_id FROM project WHERE name=?)
           AND task_record_id=? AND state IN (${TASK_FLOW_OPEN_STAGE_STATES_SQL})
         ORDER BY updated_at DESC,number DESC`,
      )
      .all(project, taskRecordId)
  }

  stageIdentityMap(): Array<{ number: number; record_id: string }> {
    return this.database
      .query<{ number: number; record_id: string }, []>(
        'SELECT number,record_id FROM workflow_cursor ORDER BY number',
      )
      .all()
  }

  stageHoldingTaskKey(input: {
    project: string
    workflow: string
    mode: string
    key: string
  }): { id: number } | null {
    return this.database
      .query<{ id: number }, [string, string, string, string]>(
        `SELECT number id FROM workflow_cursor
         WHERE project_record_id=(SELECT record_id FROM project WHERE name=?)
           AND workflow_slug=? AND mode_slug=? AND workflow_key=?
           AND state NOT IN (${TASK_FLOW_CLOSED_STAGE_STATES_SQL}) LIMIT 1`,
      )
      .get(input.project, input.workflow, input.mode, input.key)
  }

  stageRevision(recordId: string): number | null {
    return (
      this.database
        .query<{ revision: number }, [string]>(
          'SELECT revision FROM workflow_cursor WHERE record_id=?',
        )
        .get(recordId)?.revision ?? null
    )
  }

  flowState(recordId: string): {
    record_id: string
    revision: number
    open_stage_cursor_record_id: string | null
    parent_flow_record_id: string | null
  } | null {
    return this.database
      .query<
        {
          record_id: string
          revision: number
          open_stage_cursor_record_id: string | null
          parent_flow_record_id: string | null
        },
        [string]
      >(
        'SELECT record_id,revision,open_stage_cursor_record_id,parent_flow_record_id FROM task_flow WHERE record_id=?',
      )
      .get(recordId)
  }

  textsForFlowLineage(flowRecordId: string, stageRecordId: string): TaskFlowTextRow[] {
    return this.database
      .query<TaskFlowTextRow, [string, string]>(
        `WITH RECURSIVE lineage(record_id,parent_flow_record_id,depth,path) AS (
           SELECT record_id,parent_flow_record_id,0,','||record_id||',' FROM task_flow WHERE record_id=?
           UNION ALL
           SELECT parent.record_id,parent.parent_flow_record_id,lineage.depth+1,
                  lineage.path||parent.record_id||','
             FROM task_flow parent JOIN lineage ON parent.record_id=lineage.parent_flow_record_id
            WHERE instr(lineage.path,','||parent.record_id||',')=0
         )
         SELECT text.record_id id,text.cursor_record_id,text.step_ordinal,text.step_slug,text.body
           FROM lineage JOIN workflow_cursor cursor ON cursor.task_flow_record_id=lineage.record_id
           JOIN workflow_step_text text ON text.cursor_record_id=cursor.record_id
          WHERE lineage.depth>0 OR cursor.record_id=?
          ORDER BY lineage.depth DESC,cursor.number,text.step_ordinal,text.rowid`,
      )
      .all(flowRecordId, stageRecordId)
  }

  textsForStage(stageRecordId: string): TaskFlowTextRow[] {
    return this.database
      .query<TaskFlowTextRow, [string]>(
        `SELECT record_id id,cursor_record_id,step_ordinal,step_slug,body
         FROM workflow_step_text WHERE cursor_record_id=? ORDER BY step_ordinal,rowid`,
      )
      .all(stageRecordId)
  }

  textByRecordId(recordId: string): TaskFlowTextBodyRow | null {
    return this.database
      .query<TaskFlowTextBodyRow, [string]>(
        'SELECT cursor_record_id,step_ordinal,step_slug,body FROM workflow_step_text WHERE record_id=? AND cursor_record_id IS NOT NULL',
      )
      .get(recordId)
  }

  textAttachmentByRecordId(recordId: string): TaskFlowTextRow | null {
    return this.database
      .query<TaskFlowTextRow, [string]>(
        `SELECT record_id id,cursor_record_id,step_ordinal,step_slug,body,created_at
         FROM workflow_step_text WHERE record_id=? AND cursor_record_id IS NOT NULL`,
      )
      .get(recordId)
  }

  textRecordIdsForStage(stageRecordId: string): string[] {
    return this.database
      .query<{ record_id: string }, [string]>(
        'SELECT record_id FROM workflow_step_text WHERE cursor_record_id=?',
      )
      .all(stageRecordId)
      .map((row) => row.record_id)
  }

  copiedTextRecordIdsForStage(stageRecordId: string): string[] {
    return this.database
      .query<{ workflow_text_record_id: string }, [string]>(
        'SELECT workflow_text_record_id FROM workflow_text_copy WHERE cursor_record_id=?',
      )
      .all(stageRecordId)
      .map((row) => row.workflow_text_record_id)
  }

  stageProject(recordId: string): string | null {
    return (
      this.database
        .query<{ project: string }, [string]>(
          'SELECT project FROM workflow_cursor WHERE record_id=?',
        )
        .get(recordId)?.project ?? null
    )
  }

  liveTextAttachment(recordId: string): { cursor: number; step_slug: string; body: string } | null {
    return this.database
      .query<{ cursor: number; step_slug: string; body: string }, [string]>(
        `SELECT c.number cursor,t.step_slug,t.body FROM workflow_step_text t
         JOIN workflow_cursor c ON c.record_id=t.cursor_record_id WHERE t.record_id=?`,
      )
      .get(recordId)
  }

  copiedTextReference(recordId: string): string | null {
    return (
      this.database
        .query<{ task_document_reference: string }, [string]>(
          'SELECT task_document_reference FROM workflow_text_copy WHERE workflow_text_record_id=? AND cursor_record_id IS NOT NULL',
        )
        .get(recordId)?.task_document_reference ?? null
    )
  }

  textCopy(recordId: string): TaskFlowTextCopyRow | null {
    return (
      this.database
        .query<TaskFlowTextCopyRow, [string]>(
          `SELECT cursor_record_id,task_document_reference,copied_at
           FROM workflow_text_copy WHERE workflow_text_record_id=? AND cursor_record_id IS NOT NULL`,
        )
        .get(recordId) ?? null
    )
  }

  openObligationRecordIds(stageRecordId: string): string[] {
    return this.database
      .query<{ record_id: string }, [string]>(
        'SELECT record_id FROM workflow_obligation WHERE cursor_record_id=? AND satisfied_at IS NULL AND abandoned_at IS NULL',
      )
      .all(stageRecordId)
      .map((row) => row.record_id)
  }

  openObligations(stageRecordId: string): TaskFlowOpenObligationRow[] {
    return this.openObligationRows([stageRecordId]).map(({ cursor_record_id: _, ...row }) => row)
  }

  obligationByRecordId(recordId: string): TaskFlowObligationRow | null {
    return this.database
      .query<TaskFlowObligationRow, [string]>(
        `SELECT ${WORKFLOW_OBLIGATION_FLOOR_COLUMNS},cursor_record_id,satisfied_at,abandoned_at
         FROM workflow_obligation WHERE record_id=? AND cursor_record_id IS NOT NULL`,
      )
      .get(recordId)
  }

  nextKeylessInstanceSlot(input: {
    projectRecordId: string
    workflow: string
    mode: string
    sessionId: string | null
    machineId: string
  }): number {
    return this.database
      .query<{ n: number }, [string, string, string, string | null, string | null, string]>(
        `SELECT COUNT(*)+1 n FROM workflow_cursor
         WHERE project_record_id=? AND workflow_slug=? AND mode_slug=? AND workflow_key=''
           AND (session_id=? OR (? IS NULL AND session_id IS NULL AND opened_machine_id=?))`,
      )
      .get(
        input.projectRecordId,
        input.workflow,
        input.mode,
        input.sessionId,
        input.sessionId,
        input.machineId,
      )!.n
  }

  flowForTask(taskRecordId: string): { record_id: string; revision: number } | null {
    return this.database
      .query<{ record_id: string; revision: number }, [string]>(
        'SELECT record_id,revision FROM task_flow WHERE task_record_id=?',
      )
      .get(taskRecordId)
  }

  hasStage(recordId: string): boolean {
    return Boolean(
      this.database
        .query<{ record_id: string }, [string]>(
          'SELECT record_id FROM workflow_cursor WHERE record_id=?',
        )
        .get(recordId),
    )
  }

  stagesNeedingTaskLink(project: string, workflowKey: string) {
    return this.database
      .query<TaskFlowTaskLinkStageRow, [string, string]>(
        `SELECT record_id,revision,updated_at,state FROM workflow_cursor
         WHERE project_record_id=(SELECT record_id FROM project WHERE name=?)
           AND workflow_key=? AND task_record_id IS NULL ORDER BY record_id`,
      )
      .all(project, workflowKey)
  }

  unlinkedLabelHolder(input: {
    project: string
    workflow: string
    mode: string
    key: string
  }): number | null {
    return (
      this.database
        .query<{ number: number }, [string, string, string, string]>(
          `SELECT number FROM workflow_cursor
           WHERE project_record_id=(SELECT record_id FROM project WHERE name=?)
             AND workflow_slug=? AND mode_slug=? AND workflow_key=? AND instance_id=''
           LIMIT 1`,
        )
        .get(input.project, input.workflow, input.mode, input.key)?.number ?? null
    )
  }

  closeOutShipTaskStage(
    sessionId: string,
    project: string,
    branch: string,
  ): TaskFlowCloseOutStageRow[] {
    return questions.closeOutShipTaskStage(this.database, sessionId, project, branch)
  }

  waitingWorkflowQuestions(): TaskFlowWaitingQuestionRow[] {
    this.assertLocalRead('waitingWorkflowQuestions')
    return questions.waitingWorkflowQuestions(this.database)
  }

  cursorWorkForSession(sessionId: string): TaskFlowCursorWorkRow[] {
    return questions.cursorWorkForSession(this.database, sessionId)
  }

  cursorLifecycleForSession(sessionId: string): TaskFlowCursorLifecycleRow[] {
    return questions.cursorLifecycleForSession(this.database, sessionId)
  }

  openStagesForSession(sessionId: string): TaskFlowOpenSessionStageRow[] {
    return questions.openStagesForSession(this.database, sessionId)
  }

  keylessSessionCursors(project: string | null): TaskFlowKeylessSessionCursorRow[] {
    return questions.keylessSessionCursors(this.database, project)
  }

  workflowInboxQuestions(): TaskFlowInboxQuestionRow[] {
    return questions.workflowInboxQuestions(this.database)
  }

  rulingRows(input: {
    kind: 'workflow' | 'run' | 'all'
    since?: string
    after: number | null
    cursor: number | null
  }): TaskFlowRulingRow[] {
    return questions.rulingRows(this.database, input)
  }

  rulingFileQuestion(questionId: string): TaskFlowRulingFileRow | null {
    return questions.rulingFileQuestion(this.database, questionId)
  }

  questionCloseFacts(questionId: string): TaskFlowQuestionCloseRow | null {
    return questions.questionCloseFacts(this.database, questionId)
  }

  overturnRulingRow(questionId: string): TaskFlowOverturnRulingRow | null {
    return questions.overturnRulingRow(this.database, questionId)
  }

  pendingTaskLinks(table: 'workflow_cursor' | 'question'): TaskFlowPendingTaskLinkRow[] {
    return questions.pendingTaskLinks(this.database, table)
  }

  linkedTaskReferences(table: 'workflow_cursor' | 'question'): TaskFlowLinkedTaskReferenceRow[] {
    return questions.linkedTaskReferences(this.database, table)
  }

  projectReferenceCounts(projectRecordId: string): {
    workflow_cursor: number
    task_flow: number
  } {
    return {
      workflow_cursor: this.database
        .query<{ n: number }, [string]>(
          'SELECT COUNT(*) AS n FROM workflow_cursor WHERE project_record_id=?',
        )
        .get(projectRecordId)!.n,
      task_flow: this.database
        .query<{ n: number }, [string]>(
          'SELECT COUNT(*) AS n FROM task_flow WHERE project_record_id=?',
        )
        .get(projectRecordId)!.n,
    }
  }

  relinkProjectReferences(
    oldRecordId: string,
    newRecordId: string,
  ): Record<'task_flow' | 'workflow_cursor', number> {
    return writeTransaction(
      () => ({
        workflow_cursor: this.database
          .query('UPDATE workflow_cursor SET project_record_id=? WHERE project_record_id=?')
          .run(newRecordId, oldRecordId).changes,
        task_flow: this.database
          .query('UPDATE task_flow SET project_record_id=? WHERE project_record_id=?')
          .run(newRecordId, oldRecordId).changes,
      }),
      this.database,
    )
  }

  renameStageProject(currentName: string, nextName: string): void {
    questions.renameStageProject(this.database, currentName, nextName)
  }

  taskRulingRows(project: string, taskRecordId: string, limit: number): TaskFlowTaskRulingRow[] {
    return questions.taskRulingRows(this.database, project, taskRecordId, limit)
  }

  localQuestionProjects(): Array<{ project: string | null }> {
    return questions.localQuestionProjects(this.database)
  }
}

export function sqliteTaskFlowLocalStore(database: Database): SqliteTaskFlowStore {
  return new SqliteTaskFlowStore(database, true)
}

type SqliteTaskFlowReadMethod = Exclude<
  keyof SqliteTaskFlowStore,
  TaskFlowWriteMethod | 'stageRevision'
>
type SqliteTaskFlowReadStore = {
  [K in SqliteTaskFlowReadMethod]: SqliteTaskFlowStore[K] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<R>
    : never
}
type SqliteTaskFlowReadStoreWithOpenStages = SqliteTaskFlowReadStore & {
  listOpenStages(input: { project?: string; sessionId?: string }): Promise<TaskFlowListedStageRow[]>
}

/** Delegates async reads to the single synchronous SQLite implementation. */
export function sqliteTaskFlowReadStore(database: Database): SqliteTaskFlowReadStoreWithOpenStages {
  const local = new SqliteTaskFlowStore(database)
  const listStages = async (input: TaskFlowStageListInput<TaskFlowStageState>) => {
    const rows = local.listStages(input)
    const openByCursor = new Map<string, number>()
    for (const row of await openQuestionsForCursors(
      database,
      rows.map(({ record_id }) => record_id),
    )) {
      const cursorId = row.workflow_cursor_record_id
      if (!openByCursor.has(cursorId)) openByCursor.set(cursorId, row.number)
    }
    return rows.map((row) => ({
      ...row,
      question_number: openByCursor.get(row.record_id) ?? null,
    }))
  }
  return {
    openStageForTask: async (taskRecordId) => local.openStageForTask(taskRecordId),
    flowProjectionForTask: async (taskRecordId) => local.flowProjectionForTask(taskRecordId),
    stageByRecordId: async (recordId) => local.stageByRecordId(recordId),
    stageSummaries: async (recordIds) => local.stageSummaries(recordIds),
    latestStageForTask: async (input) => local.latestStageForTask(input),
    openKeylessStages: async (input) => local.openKeylessStages(input),
    activeStageModes: async (input) => local.activeStageModes(input),
    listStages,
    listOpenStages: async (input) => listStages({ ...input, states: TASK_FLOW_OPEN_STAGE_STATES }),
    keyedStageHistory: async (input) => local.keyedStageHistory(input),
    openStageWorktrees: async () => local.openStageWorktrees(),
    activeStageAutonomy: async (project, taskRecordId) =>
      local.activeStageAutonomy(project, taskRecordId),
    stageIdentityMap: async () => local.stageIdentityMap(),
    stageByHandle: async (project, cursor) => local.stageByHandle(project, cursor),
    stageHoldingTaskKey: async (input) => local.stageHoldingTaskKey(input),
    waitingWorkflowQuestions: async () => local.waitingWorkflowQuestions(),
    flowState: async (recordId) => local.flowState(recordId),
    textsForStage: async (stageRecordId) => local.textsForStage(stageRecordId),
    textsForFlowLineage: async (flowRecordId, stageRecordId) =>
      local.textsForFlowLineage(flowRecordId, stageRecordId),
    textByRecordId: async (recordId) => local.textByRecordId(recordId),
    textAttachmentByRecordId: async (recordId) => local.textAttachmentByRecordId(recordId),
    textRecordIdsForStage: async (stageRecordId) => local.textRecordIdsForStage(stageRecordId),
    copiedTextRecordIdsForStage: async (stageRecordId) =>
      local.copiedTextRecordIdsForStage(stageRecordId),
    stageProject: async (recordId) => local.stageProject(recordId),
    liveTextAttachment: async (recordId) => local.liveTextAttachment(recordId),
    copiedTextReference: async (recordId) => local.copiedTextReference(recordId),
    textCopy: async (recordId) => local.textCopy(recordId),
    openObligationRecordIds: async (stageRecordId) => local.openObligationRecordIds(stageRecordId),
    openObligations: async (stageRecordId) => local.openObligations(stageRecordId),
    obligationByRecordId: async (recordId) => local.obligationByRecordId(recordId),
    nextKeylessInstanceSlot: async (input) => local.nextKeylessInstanceSlot(input),
    flowForTask: async (taskRecordId) => local.flowForTask(taskRecordId),
    hasStage: async (recordId) => local.hasStage(recordId),
    stagesNeedingTaskLink: async (project, workflowKey) =>
      local.stagesNeedingTaskLink(project, workflowKey),
    unlinkedLabelHolder: async (input) => local.unlinkedLabelHolder(input),
    closeOutShipTaskStage: async (sessionId, project, branch) =>
      local.closeOutShipTaskStage(sessionId, project, branch),
    cursorWorkForSession: async (sessionId) => local.cursorWorkForSession(sessionId),
    cursorLifecycleForSession: async (sessionId) => local.cursorLifecycleForSession(sessionId),
    openStagesForSession: async (sessionId) => local.openStagesForSession(sessionId),
    keylessSessionCursors: async (project) => local.keylessSessionCursors(project),
    workflowInboxQuestions: async () => local.workflowInboxQuestions(),
    rulingRows: async (input) => local.rulingRows(input),
    rulingFileQuestion: async (questionId) => local.rulingFileQuestion(questionId),
    questionCloseFacts: async (questionId) => local.questionCloseFacts(questionId),
    overturnRulingRow: async (questionId) => local.overturnRulingRow(questionId),
    pendingTaskLinks: async (table) => local.pendingTaskLinks(table),
    linkedTaskReferences: async (table) => local.linkedTaskReferences(table),
    projectReferenceCounts: async (projectRecordId) =>
      local.projectReferenceCounts(projectRecordId),
    taskRulingRows: async (project, taskRecordId, limit) =>
      local.taskRulingRows(project, taskRecordId, limit),
    localQuestionProjects: async () => local.localQuestionProjects(),
  }
}

/** Tests a local task claim binding without listing or decorating stages. */
export function localOpenStageExists(
  database: Database,
  project: string,
  key: string,
  session: string,
): boolean {
  return Boolean(
    database
      .query(
        `SELECT 1 FROM workflow_cursor
         WHERE project=? AND workflow_key=? AND session_id=?
           AND state IN (${TASK_FLOW_OPEN_STAGE_STATES_SQL}) LIMIT 1`,
      )
      .get(project, key, session),
  )
}
