// concern: work workflow contract shared by the SQLite and Postgres lifecycle stores

import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { newRecordId } from '../../../shared/record-id.ts'
import { installTaskShow } from '../../test/fixtures/task-reader.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import { flowCursorStore } from './flow-cursor-store.ts'
import { listedPinnedDefinition } from './flow-read-store.ts'
import { assignFlowTask } from './flow-task.ts'
import { installTaskReader, taskReader } from './task-read-port.ts'
import { startWorkflowChild } from './workflow-child-service.ts'
import { awaitWorkflowRuling, composeWorkflowWithCursor } from './workflow-cursor.ts'
import { closeCursorResult } from './workflow-cursor-close.ts'
import { ruleWorkflow } from './workflow-cursor-ruling.ts'
import { getWorkflowStepWithCursor } from './workflow-cursor-serve.ts'
import type { WorkflowEvidenceInput } from './workflow-evidence-input.ts'
import { workflowReadSpaceFor } from './workflow-read-space.ts'
import { recordedStepPlan } from './workflow-step-plan.ts'
import { attachWorkflowTextByHandle } from './workflow-text.ts'
import { parseWorkflowTree } from './workflow-tree.ts'
import { collectWorkflowTree } from './workflow-tree-files.ts'
import { composeWorkflow } from './workflows.ts'

type WorkFixturePorts = {
  database: Database
  record: RecordLifecycleClient
  projectId: string
  pin: { workflowVersionId: string; catalogueVersionId: string }
}
type WithWorkFixture = (use: (fixture: WorkFixturePorts) => Promise<void>) => Promise<void>

const root = fileURLToPath(new URL('../../..', import.meta.url))
const destination = { destinationSpaceId: '' }

function loadWork({ database, pin }: WorkFixturePorts, project: string) {
  const { workflows, steps, sequences } = parseWorkflowTree(collectWorkflowTree(root))
  const definition = workflows.find(({ slug }) => slug === 'work')!.definition
  const space = workflowReadSpaceFor(database, project)
  database.run('UPDATE workflow SET slug=?, space_id=? WHERE record_id=?', [
    'work',
    space,
    pin.workflowVersionId,
  ])
  database.run('UPDATE step_catalogue SET slug=?, space_id=? WHERE record_id=?', [
    'shared',
    space,
    pin.catalogueVersionId,
  ])
  database.run('UPDATE workflow_version SET definition=?, space_id=? WHERE record_id=?', [
    JSON.stringify(definition),
    space,
    pin.workflowVersionId,
  ])
  database.run(
    'UPDATE step_catalogue_version SET catalogue_record_id=?, definition=?, space_id=? WHERE record_id=?',
    [pin.catalogueVersionId, JSON.stringify({ steps, sequences }), space, pin.catalogueVersionId],
  )
  database.run('UPDATE project SET settings=json_patch(settings, ?) WHERE name=?', [
    JSON.stringify({
      tracker: { protocol: 'hub' },
      docs: { protocol: 'orch-docs' },
      flowTrial: true,
      autonomy: { 'ship-to': 'trunk' },
      gate: 'true',
      release: { rungs: [], mergeMethod: 'squash', requiredChecks: [] },
    }),
    project,
  ])
  return definition
}

async function startWorkAt(
  fixture: WorkFixturePorts,
  project: string,
  identity: { key: string; session: string; taskRecordId: string },
  mode: 'epic' | 'feature',
  at: 'start' | 'close-task' | 'promote-release',
  throughMerge: boolean,
  covered = true,
) {
  const { database, record, pin, projectId } = fixture
  const { key, session, taskRecordId } = identity
  const store = flowCursorStore(
    record,
    destination,
    { project, taskRecordId },
    (change) => listedPinnedDefinition(change, project, database)!,
  )
  const flow = await record.openLifecycleFlow(
    { projectId, session, machine: 'fixture-machine' },
    destination,
  )
  const keyed = await record.assignLifecycleFlow(
    { id: flow.id, session, epoch: flow.epoch, taskKey: key, kind: mode },
    destination,
  )
  const work = composeWorkflow('work', project, mode, { key }, database, {
    versionRecordId: pin.workflowVersionId,
    catalogueVersionRecordId: pin.catalogueVersionId,
  })
  const step = work.steps.find(({ slug }) => slug === at)!
  const prior = work.steps.slice(0, step.n - 1).map(({ slug }, ordinal) => ({
    slug,
    n: ordinal + 1,
    at: flow.createdAt,
    note: 'Completed the prior step.',
    ...(slug === 'merge-pr' && throughMerge ? { outcome: 'merged' } : {}),
  }))
  await store.start(
    keyed,
    { ...pin, mode, arguments: { key }, stepPlan: recordedStepPlan(work) ?? null },
    step,
    covered ? prior : prior.slice(-1),
  )
  return keyed.number!
}

function workFixture(fixture: WorkFixturePorts, project: string) {
  const { database, record } = fixture
  loadWork(fixture, project)
  const session = newRecordId()
  const taskRecordId = newRecordId()
  const key = `DEV-${taskRecordId}`.toUpperCase()
  const restore = installTaskShow({
    key,
    record_id: taskRecordId,
    project,
    title: 'Work fixture',
    parent_key: null,
    source: 'fixture',
    status: 'done',
    status_category: 'done',
    last_seen: null,
    body: null,
    opened_at: null,
  })
  const context = {
    session,
    taskRecordId,
    taskKey: key,
    lifecycleClient: record,
    lifecycleDestination: destination,
  }
  return {
    key,
    context,
    restore,
    startAt: (
      mode: 'epic' | 'feature',
      at: 'start' | 'close-task' | 'promote-release',
      throughMerge: boolean,
      covered = true,
    ) =>
      startWorkAt(
        fixture,
        project,
        { key, session, taskRecordId },
        mode,
        at,
        throughMerge,
        covered,
      ),
    advance(
      cursor: number,
      outcome?: string,
      evidence: WorkflowEvidenceInput = { task: key },
      active = false,
    ) {
      return closeCursorResult(
        {
          action: 'next',
          note: 'Recorded the result.',
          context,
          args: {},
          project,
          cursor,
          outcome,
          evidence,
          floorPorts: {
            resolveCheckout: () => ({
              project,
              checkoutPath: '/fixture',
              headIsTipOrAncestor: true,
              landingBranch: 'main',
            }),
            readTask: () => ({
              key,
              recordId: taskRecordId,
              updatedAt: null,
              status: active ? 'active' : 'done',
              statusCategory: active ? 'active' : 'done',
              commentIds: [],
            }),
          },
        },
        database,
      )
    },
  }
}

const planning = [
  ['dedupe'],
  ['refresh'],
  ['discover'],
  ['research', 'neither'],
  ['prior-art'],
  ['design', 'neither'],
  ['decompose'],
  ['signoff'],
] as const
const walks = {
  explore: [['close', 'answered']],
  feature: [...planning, ['write', 'recorded'], ['close-task', 'recorded']],
  fix: [['refresh'], ['diagnose', 'no-defect'], ['close-task', 'done']],
  epic: [...planning, ['write', 'written'], ['start', 'no-ship'], ['close-task', 'done']],
  operation: [
    ['start', 'ready'],
    ['confirm-write', 'production'],
    ['confirm-production-write'],
    ['act'],
    ['close-task', 'done'],
  ],
} as const

async function walkTrackedWork(
  fixture: WorkFixturePorts,
  project: string,
  kind: keyof typeof walks,
  work: ReturnType<typeof workFixture>,
) {
  const { database } = fixture
  const { context, key } = work
  const opened = await composeWorkflowWithCursor(
    'work',
    project,
    'explore',
    {},
    {
      ...context,
      taskKey: undefined,
      taskRecordId: null,
    },
    database,
    {},
    {},
  )
  const cursor = opened.cursor!.id
  let next = opened.cursor!.slug
  const walk = async (steps: readonly (readonly string[])[], mode: string) => {
    for (const [slug, outcome] of steps) {
      expect(next).toBe(slug!)
      const evidence = await workStepEvidence(fixture, project, work, cursor, mode, slug!, outcome)
      const result = await work.advance(cursor, outcome, evidence, outcome === 'ready')
      next = result.stepSlug ?? ''
    }
  }
  await walk([['frame'], ['investigate'], ['discuss']], 'explore')
  if (kind === 'epic') {
    const reader = taskReader()
    const { task } = await reader.show(key)
    installTaskReader({
      ...reader,
      list: async () => [{ ...task, key: 'DEV-403', record_id: newRecordId(), parent_key: key }],
    })
  }
  if (kind !== 'explore') {
    const assigned = await assignFlowTask({
      database,
      project,
      kind,
      key,
      cursor,
      session: context.session,
      lookup: async () => ({
        project,
        key,
        record_id: context.taskRecordId,
        status_category: 'open',
      }),
    })
    expect(assigned.cursor).toBe(cursor)
    next = assigned.step!
  }
  await walk(walks[kind], kind)
  expect(next).toBe('')
}

async function workStepEvidence(
  fixture: WorkFixturePorts,
  project: string,
  work: ReturnType<typeof workFixture>,
  cursor: number,
  mode: string,
  slug: string,
  outcome: string | undefined,
): Promise<WorkflowEvidenceInput> {
  const { context, key } = work
  const { database } = fixture
  const args: Record<string, string> = mode === 'explore' ? {} : { key }
  if (
    ['close', 'discover', 'signoff', 'confirm-write', 'confirm-production-write'].includes(slug)
  ) {
    await awaitWorkflowRuling(
      'work',
      project,
      mode,
      args,
      'Is the recorded disposition approved?',
      context,
      database,
      () => {},
      cursor,
    )
    const ruler = await ruleWorkflow(
      'work',
      project,
      mode,
      args,
      'The disposition is approved.',
      true,
      'cli',
      context,
      database,
      cursor,
    )
    return { ruling: ruler.questionId }
  }
  if (slug === 'refresh') {
    const id = newRecordId()
    database.run(
      `INSERT INTO probe (record_id,command,cwd,head_commit,exit_code,output_tail,created_at,kind,session_id)
       VALUES (?,'["true"]','/fixture','head',0,'Read the task.',?,'exec',?)`,
      [id, new Date().toISOString(), context.session],
    )
    return { artifacts: [`exec:${id}`] }
  }
  if (slug === 'start' || (slug === 'close-task' && outcome === 'done')) return { task: key }
  const body = [
    '## Overlap search',
    'The existing tasks and rules were read.',
    '## Conformance',
    'The task follows the project rules.',
    '## Database changes',
    'None.',
    '## New significant names',
    'None.',
  ].join('\n\n')
  const artifact = await attachWorkflowTextByHandle(cursor, body, context, database, async () => {})
  return { artifacts: [artifact] }
}

export function flowWorkContract(project: string, withFixture: WithWorkFixture) {
  test.each(Object.keys(walks) as (keyof typeof walks)[])(
    'work runs %s from the first question to close',
    (kind) =>
      withFixture(async (fixture) => {
        const work = workFixture(fixture, project)
        try {
          await walkTrackedWork(fixture, project, kind, work)
        } finally {
          work.restore()
        }
      }),
  )
  test('only explicit compose with the project trial enabled can open work', () =>
    withFixture(async (fixture) => {
      const work = workFixture(fixture, project)
      const context = { ...work.context, taskRecordId: null, taskKey: undefined }
      try {
        await expect(
          getWorkflowStepWithCursor(
            'work',
            project,
            'frame',
            {},
            'explore',
            context,
            fixture.database,
            {},
          ),
        ).rejects.toThrow('open a flow with')
        fixture.database.run(
          "UPDATE project SET settings=json_set(settings, '$.flowTrial', json('false')) WHERE name=?",
          [project],
        )
        await expect(
          composeWorkflowWithCursor(
            'work',
            project,
            'explore',
            {},
            context,
            fixture.database,
            {},
            {},
          ),
        ).rejects.toThrow('does not open flows')
        expect(
          (
            await fixture.record.listLifecycleFlows(
              { projectId: fixture.projectId, session: context.session, open: true },
              destination,
            )
          ).items,
        ).toEqual([])
      } finally {
        work.restore()
      }
    }))

  workClosingContract(project, withFixture)
  workChildContract(project, withFixture)
}

function workClosingContract(project: string, withFixture: WithWorkFixture) {
  test('work closes an epic without a merged pull request', () =>
    withFixture(async (fixture) => {
      const work = workFixture(fixture, project)
      try {
        const cursor = await work.startAt('epic', 'close-task', false)
        expect(await work.advance(cursor, 'done')).toMatchObject({
          cursorNumber: cursor,
          finished: true,
        })
      } finally {
        work.restore()
      }
    }))

  test('work ends without shipping when start closes no-ship', () =>
    withFixture(async (fixture) => {
      const work = workFixture(fixture, project)
      try {
        const cursor = await work.startAt('feature', 'start', false)
        expect(await work.advance(cursor, 'no-ship')).toMatchObject({ stepSlug: 'close-task' })
        expect(await work.advance(cursor, 'done')).toMatchObject({ finished: true })
      } finally {
        work.restore()
      }
    }))

  test('work stops promotion at the merge on an artifact', () =>
    withFixture(async (fixture) => {
      const work = workFixture(fixture, project)
      try {
        const cursor = await work.startAt('feature', 'promote-release', true)
        const evidence = await workStepEvidence(
          fixture,
          project,
          work,
          cursor,
          'feature',
          'promote-release',
          'stop-at-merge',
        )
        expect(await work.advance(cursor, 'stop-at-merge', evidence)).toMatchObject({
          stepSlug: 'close-task',
        })
        await expect(work.advance(cursor, 'recorded')).rejects.toThrow(
          'this flow merged a pull request',
        )
      } finally {
        work.restore()
      }
    }))

  test('work refuses to record a task after its pull request merged', () =>
    withFixture(async (fixture) => {
      const work = workFixture(fixture, project)
      try {
        const cursor = await work.startAt('feature', 'close-task', true)
        await expect(work.advance(cursor, 'recorded')).rejects.toThrow(
          'this flow merged a pull request',
        )
      } finally {
        work.restore()
      }
    }))
}

function workChildContract(project: string, withFixture: WithWorkFixture) {
  test.each([true, false])('work starts a child at the entry its epic covered (%p)', (covered) =>
    withFixture(async (fixture) => {
      const work = workFixture(fixture, project)
      const reader = taskReader()
      const { task: epic } = await reader.show(work.key)
      const child = {
        ...epic,
        key: 'DEV-402',
        record_id: newRecordId(),
        parent_key: epic.key,
        status: 'open',
        status_category: 'open',
      }
      installTaskReader({
        ...reader,
        show: async (key) => ({ task: key === child.key ? child : epic }),
        list: async () => [epic, child],
      })
      try {
        const cursor = await work.startAt('epic', 'start', false, covered)
        const opened = await startWorkflowChild(
          { project, cursor, task: child.key, callerSession: work.context.session },
          async () => {},
          fixture.database,
        )
        expect(opened).toMatchObject({
          child: child.key,
          kind: 'feature',
          parentFlowRecordId: null,
          parentEpic: { key: epic.key, number: cursor },
          cursor: { slug: covered ? 'start' : 'dedupe' },
        })
      } finally {
        work.restore()
      }
    }),
  )
}
