// concern: select and resume numbered flows for trial compose

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { LIFECYCLE_FLOW_KINDS } from '../../../shared/lifecycle-contract.ts'
import { projectByName } from '../project/project-read.ts'
import { trialsFlows } from '../project/project-settings.ts'
import { machineId } from '../record/machine-identity.ts'
import { flowCursorStore, flowProjectClient } from './flow-cursor-store.ts'
import { advanceKindEntry, flowKindEntry, kindEntrySkips } from './flow-kind-steps.ts'
import { listedPinnedDefinition } from './flow-read-store.ts'
import { requireFlowOwner, saveComposedFlow } from './task-flow-save.ts'
import { fixesDefect } from './work-phase.ts'
import { resolveCursorArguments, workflowKeyOf } from './workflow-cursor-arguments.ts'
import { workflowCursorReference } from './workflow-cursor-format.ts'
import type { SelectableCursorRow, WorkflowCursorContext } from './workflow-cursor-selection.ts'
import type { ClosedStep } from './workflow-cursor-trail.ts'
import {
  suppliedCursorTreeArguments,
  type WorkflowChangeTreeResolver,
} from './workflow-cursor-worktrees.ts'
import { readPinnedStepCatalogue, showPinnedWorkflow } from './workflow-pinned-versions.ts'
import { recordedStepPlan } from './workflow-step-plan.ts'
import { lifecycleChangeTreeHandles } from './workflow-tree-handles.ts'
import type { composeWorkflow } from './workflows.ts'

type Composition = ReturnType<typeof composeWorkflow>
type Selection = Awaited<ReturnType<typeof flowProjectClient>>

export function projectTrialsFlows(project: string, database: Database): boolean {
  const registered = projectByName(project, database)
  return registered !== null && trialsFlows(registered.settings)
}

const modeKind = (mode: string) => LIFECYCLE_FLOW_KINDS.find((kind) => kind === mode)

export function composedKindEntry(
  composition: Composition,
  kind: ReturnType<typeof modeKind>,
  key: string,
  project: Selection['project'],
  database: Database,
) {
  if (!key || !kind) return undefined
  return flowKindEntry({
    workflow: showPinnedWorkflow(composition.workflow.record_id, database),
    catalogue: readPinnedStepCatalogue(composition.catalogue.record_id, database).definition,
    kind,
    project,
  })
}

type InheritedPlanning = {
  number: number
  closed: readonly ClosedStep[]
  legacy?: 'plan' | 'epic'
}

export function entryFromEpic(
  entry: ReturnType<typeof composedKindEntry>,
  epic: InheritedPlanning | undefined,
) {
  if (!entry) return undefined
  const start = epic ? entry.mode.steps.findIndex(({ slug }) => slug === 'start') : -1
  const closed = new Set(epic?.closed.map(({ slug }) => slug))
  const beforeStart = entry.mode.steps.slice(0, start)
  if (
    !epic ||
    start < entry.ordinal ||
    (!epic.legacy && !beforeStart.every(({ slug }) => closed.has(slug)))
  )
    return { ...entry, inheritedFrom: undefined }
  return {
    ...entry,
    ordinal: start,
    shared: beforeStart,
    inheritedFrom: `planned in ${epic.legacy === 'plan' ? 'plan-task cursor' : epic.legacy === 'epic' ? 'epic cursor' : 'epic flow'} ${epic.number}`,
  }
}

async function taskFlow(selection: Selection, key: string) {
  const { client, destination, project } = selection
  let after: string | undefined
  do {
    const page = await client.listLifecycleChanges(
      { projectId: project.recordId, taskKey: key, open: true, after },
      destination,
    )
    const numbered = page.items.find((change) => change.number !== null)
    if (numbered) return numbered
    after = page.nextCursor ?? undefined
  } while (after !== undefined)
  return null
}

export async function composeTaskHasNumberedFlow(
  project: string,
  key: string,
  context: WorkflowCursorContext,
  database: Database,
) {
  const selected = await flowProjectClient(project, database, context.taskFlowClient, true)
  return Boolean(
    await taskFlow(
      {
        ...selected,
        client: context.lifecycleClient ?? selected.client,
        destination: context.lifecycleDestination ?? selected.destination,
      },
      key,
    ),
  )
}

async function sessionFlow(selection: Selection, session: string) {
  const { client, destination, project } = selection
  const page = await client.listLifecycleFlows(
    { projectId: project.recordId, session, keyless: true, open: true, limit: 1 },
    destination,
  )
  return page.items[0]?.change ?? null
}

/** Starting an open flow again serves its step; only `workflow next` can change its arguments. */
async function refuseChangedArguments(
  row: SelectableCursorRow,
  supplied: Record<string, string>,
  database: Database,
  resolveChange: WorkflowChangeTreeResolver,
) {
  const named = await suppliedCursorTreeArguments(row, supplied, database, resolveChange)
  const { args } = resolveCursorArguments(row, named, database, true)
  const stored = JSON.parse(row.args) as Record<string, string>
  const changed = Object.keys(args).filter((name) => args[name] !== stored[name])
  if (changed.length)
    throw new Error(
      `flow ${row.id} is already open with other values for ${changed.join(', ')}; ` +
        `give the new values to ${PLATFORM_SLUG} workflow next ${row.workflow_slug}${workflowCursorReference(row.id, row.project).cli}`,
    )
}

function refuseUnfitKey(composition: Composition, key: string | null | undefined) {
  if (!composition.flowOnly) return
  const mode = composition.mode!.slug
  if (!modeKind(mode) && key)
    throw new Error(
      `mode ${mode} takes no task; leave out --arg key=${key}, or choose the mode that fits the task: ${LIFECYCLE_FLOW_KINDS.join(', ')}`,
    )
  if (modeKind(mode) && !key)
    throw new Error(
      `mode ${mode} needs a task; add --arg key=<KEY>, or start with mode explore and give it a task later with ${PLATFORM_SLUG} workflow task <KEY> --kind ${mode}`,
    )
}

export async function composeNumberedFlow(
  composition: Composition,
  supplied: Record<string, string>,
  context: WorkflowCursorContext,
  database: Database,
  beforeStart: () => Promise<void>,
  epic?: InheritedPlanning,
) {
  const session = context.session
  if (!session) throw new Error('flow compose requires an active session identity')
  const key = workflowKeyOf(composition.arguments)
  if (key && !context.taskRecordId)
    throw new Error(
      `task ${key} was not found; check it with ${PLATFORM_SLUG} task show ${key} --project ${composition.project}`,
    )
  refuseUnfitKey(composition, key)
  const selection = await flowProjectClient(composition.project, database, context.taskFlowClient)
  const client = context.lifecycleClient ?? selection.client
  const destination = context.lifecycleDestination ?? selection.destination
  const scoped = { ...selection, client, destination }
  const explore = await sessionFlow(scoped, session)
  let change = key ? await taskFlow(scoped, key) : explore
  if (change) requireFlowOwner(change, session)
  const store = flowCursorStore(
    client,
    destination,
    { project: composition.project, taskRecordId: context.taskRecordId ?? null },
    (pinned) => {
      const definition = listedPinnedDefinition(pinned, composition.project, database)
      if (!definition) throw new Error(`flow ${pinned.number} is missing its pinned definition`)
      return definition
    },
  )
  const current = change && (await store.read(change.id))
  if (current) {
    if (!current.attempt_id)
      throw new Error(`flow ${current.id} has finished; run ${PLATFORM_SLUG} change close ${key}`)
    await refuseChangedArguments(current, supplied, database, (_project, changeId) =>
      lifecycleChangeTreeHandles(client, destination, changeId),
    )
    return { row: current, opened: false, explore: key ? explore?.number : null }
  }
  const mode = composition.mode!.slug
  const kind = modeKind(mode)
  const entry = entryFromEpic(
    composedKindEntry(composition, kind, key, selection.project, database),
    epic,
  )
  const advance = entry && advanceKindEntry(entry, [])
  await beforeStart()
  change = await saveComposedFlow({
    client,
    destination,
    change,
    session,
    machine: machineId(),
    projectId: selection.project.recordId,
    key,
    kind: kind ?? (fixesDefect({ workflow: composition.workflow.slug }) ? 'fix' : 'feature'),
    start: async (flow) => {
      return store.start(
        flow,
        {
          mode,
          workflowVersionId: composition.workflow.record_id,
          catalogueVersionId: composition.catalogue.record_id,
          arguments: composition.arguments,
          stepPlan: entry ? entry.stepPlan : (recordedStepPlan(composition) ?? null),
        },
        advance?.step ?? composition.steps[0]!,
        entry &&
          advance &&
          kindEntrySkips(
            entry.shared,
            advance,
            key,
            flow.createdAt,
            [],
            undefined,
            entry.inheritedFrom,
          ),
      )
    },
    readAssigned: () => taskFlow(scoped, key),
  })
  const row = await store.read(change.id)
  if (!row)
    throw new Error(`flow ${change.number} has no readable step; run workflow compose again`)
  return { row, opened: true, explore: key ? explore?.number : null }
}
