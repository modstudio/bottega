import type { Database } from 'bun:sqlite'
import { newRecordId } from '../../../shared/record-id.ts'
import { testDatabaseFixture } from '../database/test-database.fixture.ts'
import { checkCommandProjectSpace } from '../record/record-command-space.ts'
import { isClosedStageState, isOpenStageState } from '../record/record-task-flow-contract.ts'
import type { LiveCursorAutonomy } from './autonomy.ts'
import {
  productionStepCatalogue,
  promoteStepCatalogueLocal,
  setStepCatalogueLocal,
} from './step-catalogue.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import {
  abandonSelectedWorkflowCursorForClose,
  awaitWorkflowRuling,
  composeWorkflowWithCursor,
  nextWorkflowStep,
} from './workflow-cursor.ts'
import { workflowKeyOf } from './workflow-cursor-arguments.ts'
import { cursorName } from './workflow-cursor-format.ts'
import { ruleWorkflow } from './workflow-cursor-ruling.ts'
import {
  type SelectableCursorRow,
  selectWorkflowCursorForClose,
  type WorkflowCursorContext,
} from './workflow-cursor-selection.ts'
import type { WorkflowChangeTreeResolver } from './workflow-cursor-worktrees.ts'
import type { WorkflowEvidenceInput } from './workflow-evidence-input.ts'
import { type FloorEvidencePorts, productionFloorPorts } from './workflow-floor-evidence.ts'
import type { WorkflowLifecycleAttemptPorts } from './workflow-lifecycle-attempt.ts'
import { seedWorkflows } from './workflow-seeds.ts'
import type { WorkflowSelfRulingInput } from './workflow-self-ruling-mutation.ts'
import type { StageExitPorts } from './workflow-stage-exit-ports.ts'
import { installWorkflowStoreFixture } from './workflow-store.fixture.ts'
import type { TaskCursorClaimPorts } from './workflow-task-claim.ts'
import { attachWorkflowTextByHandle } from './workflow-text.ts'

export const database = testDatabaseFixture((d) => {
  seedWorkflows(d)
  installWorkflowStoreFixture(d)
  d.query(
    'INSERT INTO project (record_id,name,path,stack,settings) VALUES (lower(hex(randomblob(4))) || char(45) || lower(hex(randomblob(2))) || char(45,55) || substr(lower(hex(randomblob(2))),2) || char(45,56) || substr(lower(hex(randomblob(2))),2) || char(45) || lower(hex(randomblob(6))),?,?,?,?)',
  ).run(
    'fixture',
    process.cwd(),
    'bun',
    JSON.stringify({
      gate: 'bun run check',
      trunk: 'develop',
      space: 'fixture-space',
      docs: { protocol: 'orch-docs' },
      tracker: { protocol: 'hub' },
    }),
  )
})

export const args = { key: 'DEV-822', branch: 'DEV-822-work', worktree: '/tmp/work' }
export const context = { session: 'session-one', taskRecordId: 'task-DEV-822' }
export const matchingCheckout = {
  headIsTipOrAncestor: true,
  landingBranch: 'main',
  ...{ project: 'fixture', branch: args.branch, checkoutPath: '/tmp/work' },
}

export function admissionEnforcingTaskClaimPorts(
  database: Database,
  options: {
    action?: 'taken' | 'renewed' | 'taken-over'
    takes?: string[]
    releases?: string[]
  } = {},
): TaskCursorClaimPorts {
  return {
    take: async ({ project, key, session }) => {
      const ownsOpenStage = (await taskFlowReadStore(database).openStagesForSession(session)).some(
        (stage) =>
          stage.project === project && stage.workflow_key === key && isOpenStageState(stage.state),
      )
      if (!ownsOpenStage)
        throw new Error(
          `fixture hosted admission: no running or awaiting-ruling stage keyed ${key} for session ${session}`,
        )
      options.takes?.push(key)
      return {
        action: options.action ?? 'taken',
        recordId: 'admission-enforcing-claim',
        number: 1,
      } as never
    },
    release: async ({ key }) => {
      options.releases?.push(key)
      return { released: 1 }
    },
  }
}

export async function prepareOperatorRulingCursor(d: Database, session: string | null) {
  const current = productionStepCatalogue(d).definition
  const steps = current.steps.map((step) =>
    step.slug === 'rebase' ? { ...step, floor: ['ruling'], operatorRuling: true } : step,
  )
  const draft = setStepCatalogueLocal(
    { ...current, steps },
    'relayed operator ruling fixture',
    'test',
    d,
  )
  promoteStepCatalogueLocal(draft.n, 'relayed operator ruling fixture', 'test', d)
  const ownerContext = { ...context, session }
  const composition = await composeWorkflowWithCursor(
    'flow',
    'fixture',
    'default',
    args,
    ownerContext,
    d,
    {},
    {},
  )
  await awaitWorkflowRuling(
    'flow',
    'fixture',
    'default',
    args,
    'Proceed?',
    ownerContext,
    d,
    () => {},
  )
  return composition.cursor!.id
}

export function relayOperatorRuling(d: Database, session: string) {
  return ruleWorkflow(
    'flow',
    'fixture',
    'default',
    args,
    'Proceed.',
    true,
    'cli',
    { ...context, session },
    d,
  )
}

export const testPorts = {
  readTask: (key: string) => ({
    recordId: `task-${key}`,
    key,
    updatedAt: null,
    status: 'done' as const,
    statusCategory: 'done' as const,
    commentIds: [1],
  }),
  resolveCheckout: () => matchingCheckout,
  viewPullRequest: () => ({
    state: 'MERGED',
    mergedAt: '2026-09-01',
    headRefName: 'DEV-822-work',
    baseRefName: 'main',
    url: 'https://github.com/acme/app/pull/1',
  }),
  resolveTreeCommit: () => 'abc',
}

export async function attachWorkflowFloorArtifact(
  row: Pick<SelectableCursorRow, 'id'>,
  cursorContext: WorkflowCursorContext,
  d: Database,
): Promise<string> {
  return await attachWorkflowTextByHandle(
    row.id,
    'handoff floor evidence',
    cursorContext,
    d,
    checkCommandProjectSpace,
  )
}

export function installEvidence(
  d: Database,
  project: string,
  slug: string,
  mode: string,
  callArgs: Record<string, string>,
  callContext: { session?: string | null; instance?: string },
): WorkflowEvidenceInput {
  const key = callArgs.key?.trim() ?? ''
  const instance = key ? '' : (callContext.session ?? callContext.instance ?? '')
  const row = d
    .query<{ record_id: string; ordinal: number; step_slug: string; state: string }, string[]>(
      `SELECT record_id,ordinal,step_slug,state FROM workflow_cursor
        WHERE project=? AND workflow_slug=? AND mode_slug=? AND workflow_key=?
          AND ${key ? 'instance_id=?' : 'session_id=?'} ORDER BY number DESC`,
    )
    .get(project, slug, mode, key, instance)
  if (!row || isClosedStageState(row.state)) return {}
  const gate =
    d
      .query<{ number: number }, []>(
        `SELECT number FROM gate_execution WHERE finished_at IS NOT NULL AND exit_code=0 LIMIT 1`,
      )
      .get()?.number ??
    (() => {
      const recordId = newRecordId()
      d.query(
        `INSERT INTO gate_execution (record_id, run_record_id,requested_at,started_at,finished_at,exit_code,cwd,head_commit)
         VALUES (?, NULL,'2026-09-01','2026-09-01','2026-09-01',0,'/tmp/work','abc')`,
      ).run(recordId)
      return d
        .query<{ number: number }, [string]>('SELECT number FROM gate_execution WHERE record_id=?')
        .get(recordId)!.number
    })()
  const probe =
    d.query<{ number: number }, []>('SELECT number FROM probe LIMIT 1').get()?.number ??
    (
      d
        .query<{ number: number }, []>(
          `INSERT INTO probe (record_id,number,command,cwd,head_commit,exit_code,output_tail,created_at)
           VALUES ('${newRecordId()}',(SELECT COALESCE(MAX(number),0)+1 FROM probe),'["true"]','/tmp','abc',0,'','2026-09-01') RETURNING number`,
        )
        .get() as { number: number }
    ).number
  const taskKey = key || 'DEV-822'
  d.query(
    `INSERT OR IGNORE INTO branch_landing_record
      (record_id,project,project_record_id,branch,tip,pr_number,merge_commit,merged_at,recorded_at)
     VALUES (?,?,(SELECT record_id FROM project WHERE name=?),?,?,?,?,?,?)`,
  ).run(
    newRecordId(),
    project,
    project,
    `${taskKey}-work`,
    'abc',
    1,
    'def',
    '2026-09-01',
    '2026-09-01',
  )
  const ruling = d
    .query<{ number: number }, (string | number | null)[]>(
      `INSERT INTO question
        (number,record_id,workflow_cursor_record_id,workflow_key,asked_at,question,asked_via,answered_at,answer,
         workflow_step_ordinal,workflow_step_slug)
       VALUES ((SELECT COALESCE(MAX(number),0)+1 FROM question),'${newRecordId()}',?,?,?,?, 'workflow', ?, 'yes', ?, ?) RETURNING number`,
    )
    .get(
      row.record_id,
      key || null,
      '2026-09-01',
      'floor ruling?',
      '2026-09-01',
      row.ordinal + 1,
      row.step_slug,
    ) as { number: number }
  return { gate, artifacts: [`probe:${probe}`], ruling: ruling.number, task: taskKey }
}

export function closeStep(
  slug: string,
  project: string,
  mode: string,
  callArgs: Record<string, string>,
  note: string | undefined,
  callContext: { session?: string | null; instance?: string },
  d: Database,
) {
  return selectAndNextWorkflowStep(
    slug,
    project,
    mode,
    callArgs,
    note,
    callContext,
    d,
    installEvidence(d, project, slug, mode, callArgs, callContext),
    testPorts,
  )
}

/** Selects a cursor through the same path as the production close service, then advances it. */
export async function selectAndNextWorkflowStep(
  slug: string,
  project: string,
  mode: string,
  callArgs: Record<string, string>,
  note: string | undefined,
  callContext: WorkflowCursorContext,
  d: Database,
  evidence: WorkflowEvidenceInput = {},
  ports: FloorEvidencePorts = productionFloorPorts(),
  cursor?: number,
  selfRuling?: WorkflowSelfRulingInput,
  outcome?: string,
  live?: LiveCursorAutonomy,
  resolveChange?: WorkflowChangeTreeResolver,
  stageExitPorts?: StageExitPorts,
  lifecycleAttemptPorts?: WorkflowLifecycleAttemptPorts,
): Promise<string> {
  const key = workflowKeyOf(callArgs)
  const row = (await selectWorkflowCursorForClose(
    { project, workflow: slug, mode, ...(key ? { key } : {}) },
    cursor,
    callContext.session,
    d,
    callContext.taskRecordId,
    callContext.taskStatusCategory,
    callContext.taskFlowClient,
  )) as SelectableCursorRow | null
  if (!row)
    throw new Error(`${cursorName(slug, mode, key)} has no cursor; compose the workflow first`)
  return (
    await nextWorkflowStep(
      row,
      project,
      callArgs,
      note,
      callContext,
      d,
      evidence,
      ports,
      selfRuling,
      outcome,
      live,
      resolveChange,
      stageExitPorts,
      lifecycleAttemptPorts,
    )
  ).text
}

/** Abandons a cursor the way the close service does: select it, then close the selected row. */
export async function abandonCursor(
  slug: string,
  project: string,
  mode: string,
  callArgs: Record<string, string>,
  reason: string | undefined,
  callContext: WorkflowCursorContext,
  d: Database,
  cursor?: number,
): Promise<string> {
  const key = workflowKeyOf(callArgs)
  const row = (await selectWorkflowCursorForClose(
    { project, workflow: slug, mode, ...(key ? { key } : {}) },
    cursor,
    callContext.session,
    d,
    callContext.taskRecordId,
    callContext.taskStatusCategory,
    callContext.taskFlowClient,
  )) as SelectableCursorRow | null
  if (!row) throw new Error(`fixture has no ${slug} cursor to abandon`)
  return await abandonSelectedWorkflowCursorForClose(row, reason, callContext, d, callArgs)
}
