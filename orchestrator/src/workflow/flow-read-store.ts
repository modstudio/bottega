// concern: cursor-first reads of pinned lifecycle flows

import type { Database } from 'bun:sqlite'
import {
  type LifecycleFlowPosition,
  type LifecycleObligation,
  selectLifecycleRound,
} from '../../../shared/lifecycle-contract.ts'
import { projectByName } from '../project/project-read.ts'
import type { RecordTaskFlowClient } from '../record/record-api-client-task-flow.ts'
import { isClosedStageState } from '../record/record-task-flow-contract.ts'
import { type FlowCursorRow, isFlowCursor } from './flow-cursor-row.ts'
import { flowCursorStore, flowProjectClient, readFlowChange } from './flow-cursor-store.ts'
import { flowListReads } from './flow-list-reads.ts'
import type {
  TaskFlowObligationRow,
  TaskFlowOpenObligationRow,
  TaskFlowStageCursorRow,
  TaskFlowTextRow,
} from './task-flow-store-types.ts'
import {
  findPinnedStepCatalogue,
  findPinnedWorkflow,
  readPinnedStepCatalogue,
  showPinnedWorkflow,
} from './workflow-pinned-versions.ts'
import { decideStepPlan, storedStepPlan } from './workflow-step-plan.ts'
import { expandWorkflowModeSteps } from './workflow-step-sequences.ts'
import { resolveHubTaskReference } from './workflow-task-reference.ts'
import { lifecycleChangeTreeHandles } from './workflow-tree-handles.ts'

export type FlowReadScope =
  | FlowCursorRow
  | {
      project: string
      workflowKey?: string
      taskRecordId?: string | null
    }

function pinnedDefinition(
  change: LifecycleFlowPosition['change'],
  project: Awaited<ReturnType<typeof flowProjectClient>>['project'],
  database: Database,
) {
  const workflow = showPinnedWorkflow(change.workflowVersionId!, database)
  const catalogue = readPinnedStepCatalogue(change.catalogueVersionId!, database)
  return definePinnedFlow(change, project, workflow, catalogue)
}

export function definePinnedFlow(
  change: LifecycleFlowPosition['change'],
  project: Awaited<ReturnType<typeof flowProjectClient>>['project'],
  workflow: ReturnType<typeof showPinnedWorkflow>,
  catalogue: ReturnType<typeof readPinnedStepCatalogue>,
) {
  const mode = workflow.definition.modes.find(({ slug }) => slug === change.mode)
  if (!mode)
    throw new Error(`flow ${change.number} has no mode "${change.mode}" in its pinned workflow`)
  const { entries } = decideStepPlan({
    workflow: workflow.slug,
    mode: mode.slug,
    project: project.name,
    entries: expandWorkflowModeSteps(mode.steps, catalogue.definition.sequences ?? []),
    catalogueSteps: catalogue.definition.steps,
    settings: project.settings.steps,
    recorded: storedStepPlan(JSON.stringify(change.stepPlan)),
  })
  const selected = entries.map(
    ({ slug }) => catalogue.definition.steps.find((step) => step.slug === slug)!,
  )
  return {
    workflow: { slug: String(workflow.slug), version: Number(workflow.n) },
    catalogue: { version: catalogue.n },
    mode,
    steps: selected,
  }
}

export function listedPinnedDefinition(
  change: LifecycleFlowPosition['change'],
  name: string,
  database: Database,
) {
  const project = projectByName(name, database)
  const catalogue = findPinnedStepCatalogue(change.catalogueVersionId!, database)
  const workflow = findPinnedWorkflow(change.workflowVersionId!, database)
  return project && catalogue && workflow
    ? definePinnedFlow(change, project, workflow, catalogue)
    : null
}

async function taskId(scope: FlowReadScope, key: string): Promise<string> {
  const sameKey = 'workflow_key' in scope ? scope.workflow_key : scope.workflowKey
  const id =
    sameKey === key && ('workflow_key' in scope || scope.taskRecordId !== undefined)
      ? 'workflow_key' in scope
        ? scope.task_record_id
        : scope.taskRecordId
      : (await resolveHubTaskReference(scope.project, key))?.record_id
  if (!id)
    throw new Error(
      `flow task ${key} in project ${scope.project} is unresolved; fix the task in the project's tracker, then retry`,
    )
  return id
}

async function readFlow(
  scope: FlowReadScope,
  selector: { id: string } | { number: number; open?: true },
  database: Database,
  overrides?: RecordTaskFlowClient,
) {
  if (!projectByName(scope.project, database)) return null
  const { client, destination, project } = await flowProjectClient(
    scope.project,
    database,
    overrides,
    true,
  )
  const id =
    'id' in selector
      ? selector.id
      : selectLifecycleRound(
          await allPages((after) =>
            client.listLifecycleChanges(
              { projectId: project.recordId, number: selector.number, open: selector.open, after },
              destination,
            ),
          ),
        )?.id
  if (!id) return null
  const store = flowCursorStore(
    client,
    destination,
    { project: project.name, taskRecordId: null },
    (change) => pinnedDefinition(change, project, database),
  )
  return store.read(id, (key) => taskId(scope, key), project.recordId)
}

export async function allPages<T>(
  read: (after?: string) => Promise<{ items: T[]; nextCursor: string | null }>,
): Promise<T[]> {
  const items: T[] = []
  let after: string | undefined
  do {
    const page = await read(after)
    items.push(...page.items)
    after = page.nextCursor ?? undefined
  } while (after !== undefined)
  return items
}

function obligationFloor(row: FlowCursorRow, item: LifecycleObligation) {
  return {
    id: item.id,
    floor: item.floor,
    require_pull_request: item.requirePullRequest,
    operator_ruling: item.operatorRuling,
    expected_exit_code: item.expectedExitCode,
    expected_status: item.expectedStatus,
    floor_deferrable: item.floorDeferrable,
    cursor_number: row.id,
    cursor_project: row.project,
  }
}

function flowChildren(row: FlowCursorRow, database: Database, overrides?: RecordTaskFlowClient) {
  const listTexts = async () => {
    const { client, destination } = await flowProjectClient(row.project, database, overrides, true)
    return allPages((after) =>
      client.listLifecycleStepTexts({ changeId: row.record_id, after }, destination),
    )
  }
  const listObligations = async () => {
    const { client, destination } = await flowProjectClient(row.project, database, overrides, true)
    return allPages((after) =>
      client.listLifecycleObligations({ changeId: row.record_id, after }, destination),
    )
  }
  const texts = async (): Promise<TaskFlowTextRow[]> =>
    (await listTexts()).flatMap((item) =>
      item.stepOrdinal === null || item.stepSlug === null
        ? []
        : [
            {
              id: item.id,
              cursor_record_id: row.record_id,
              step_ordinal: item.stepOrdinal,
              step_slug: item.stepSlug,
              body: item.body,
              created_at: item.createdAt ?? undefined,
            },
          ],
    )
  const obligations = async () =>
    (await listObligations())
      .filter(({ satisfiedAt, abandonedAt }) => !satisfiedAt && !abandonedAt)
      .map((item) => ({
        ...obligationFloor(row, item),
        stepOrdinal: item.stepOrdinal,
        stepSlug: item.stepSlug,
      }))
  return {
    texts,
    obligations,
    async copiedIds() {
      return (await listTexts()).filter(({ copy }) => copy).map(({ id }) => id)
    },
    async obligationById(id: string): Promise<TaskFlowObligationRow | null> {
      const item = (await listObligations()).find((item) => item.id === id)
      return item
        ? {
            ...obligationFloor(row, item),
            cursor_record_id: row.record_id,
            satisfied_at: item.satisfiedAt,
            abandoned_at: item.abandonedAt,
          }
        : null
    },
  }
}

type CursorReads = {
  stageByHandle(project: string | undefined, number: number): Promise<TaskFlowStageCursorRow | null>
  stageByRecordId(id: string): Promise<TaskFlowStageCursorRow | null>
  textsForStage(id: string): Promise<TaskFlowTextRow[]>
  textRecordIdsForStage(id: string): Promise<string[]>
  copiedTextRecordIdsForStage(id: string): Promise<string[]>
  openObligations(id: string): Promise<TaskFlowOpenObligationRow[]>
  openObligationRecordIds(id: string): Promise<string[]>
  obligationByRecordId(id: string): Promise<TaskFlowObligationRow | null>
}

export function flowReadStore<T extends CursorReads & Parameters<typeof flowListReads>[0]>(
  cursor: T,
  database: Database,
  client?: RecordTaskFlowClient,
  scope?: FlowReadScope,
) {
  const row = isFlowCursor(scope) ? scope : null
  const children = row ? flowChildren(row, database, client) : null
  const matches = (id: string) => id === row?.record_id
  const childrenReads = {
    async stageByHandle(project: string | undefined, number: number) {
      const stored = await cursor.stageByHandle(project, number)
      const target =
        scope && (!project || scope.project === project) ? scope : project ? { project } : undefined
      if (!target || (stored && !isClosedStageState(stored.state))) return stored
      const flow = await readFlow(
        target,
        { number, open: stored ? true : undefined },
        database,
        client,
      )
      return flow ?? stored
    },
    async stageByRecordId(id: string) {
      const stored = await cursor.stageByRecordId(id)
      return stored ?? (scope ? readFlow(scope, { id }, database, client) : null)
    },
    async stageOwnerByRecordId(id: string) {
      const stored = await cursor.stageByRecordId(id)
      if (stored) return { session_id: stored.session_id, project: stored.project }
      if (!scope) return null
      const target = await flowProjectClient(scope.project, database, client, true)
      const change = await readFlowChange(
        target.client,
        target.destination,
        id,
        target.project.recordId,
      )
      return change ? { session_id: change.ownerSession, project: scope.project } : null
    },
    textsForStage: (id: string) =>
      matches(id) && children ? children.texts() : cursor.textsForStage(id),
    textRecordIdsForStage: async (id: string) =>
      matches(id) && children
        ? (await children.texts()).map(({ id }) => id)
        : cursor.textRecordIdsForStage(id),
    copiedTextRecordIdsForStage: (id: string) =>
      matches(id) && children ? children.copiedIds() : cursor.copiedTextRecordIdsForStage(id),
    openObligations: (id: string) =>
      matches(id) && children ? children.obligations() : cursor.openObligations(id),
    openObligationRecordIds: async (id: string) =>
      matches(id) && children
        ? (await children.obligations()).map(({ id }) => id)
        : cursor.openObligationRecordIds(id),
    obligationByRecordId: (id: string) =>
      children ? children.obligationById(id) : cursor.obligationByRecordId(id),
  } satisfies CursorReads & {
    stageOwnerByRecordId: (
      id: string,
    ) => Promise<{ session_id: string | null; project: string } | null>
  }
  const readTree = async (project: string, changeId: string) => {
    const target = await flowProjectClient(project, database, client, true)
    return lifecycleChangeTreeHandles(target.client, target.destination, changeId)
  }
  const reads = { ...childrenReads, ...flowListReads(cursor, readTree) }
  return new Proxy(cursor as T & typeof reads, {
    get(target, key) {
      if (Object.hasOwn(reads, key)) return Reflect.get(reads, key)
      const method = Reflect.get(target, key)
      return typeof method === 'function' ? method.bind(target) : method
    },
  })
}
