import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { installRecordApiClient } from '../../test/fixtures/record-api.ts'
import { fixtureProjectRecordId, migratedTestDatabase } from '../database/test-database.fixture.ts'
import { contextCursorOwner } from '../doc/context-write-adapter.ts'
import { operatorWaiting } from '../operator/operator-waiting.ts'
import { localQuestionHistory, questionStore } from '../question-store/question-store.ts'
import { mutateQuestion } from '../question-store/question-store-mutation.ts'
import {
  openQuestionStages,
  openQuestionsForMemberTasks,
  questionsForSession,
  questionsForWorkflowCursor,
  questionTaskRulings,
} from '../question-store/question-store-read.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import type { RecordQuestionClient } from '../record/record-api-client-question.ts'
import { queryInbox } from '../run/run-inbox.ts'
import { open, seedDefinitions, setupHosted } from './flow-command-contract.fixture.ts'
import { awaitWorkflowRuling } from './workflow-cursor.ts'
import { closeCursorResult } from './workflow-cursor-close.ts'
import { workflowCursorReference } from './workflow-cursor-format.ts'
import { ruleWorkflow } from './workflow-cursor-ruling.ts'
import { getWorkflowStepWithCursor } from './workflow-cursor-serve.ts'

const project = 'fixture'
const workflow = 'flow-commands'
const mode = 'default'
const session = 'flow-command-owner'
const args = { label: 'before' }
const artifact = 'c'.repeat(40)
export const FLOW_QUESTION_TASK = '01990000-0000-7000-8000-000000029081'
const question = 'Which option should proceed?'
const answer = 'Proceed with the reviewed option.'
const destination = { destinationSpaceId: '' }

type Contract = {
  client: () => RecordLifecycleClient
  project: () => string
  seed: () => Parameters<typeof seedDefinitions>[1]
  expire: (id: string) => void
  fault: (table: string, verb: string) => () => void
  local?: () => Database
  hosted?: RecordQuestionClient
}

async function prepare(input: Contract, database: Database) {
  const record = input.client()
  const pin = input.seed()
  const localProjectId = fixtureProjectRecordId(database)
  database.run('UPDATE project SET name=?,stack=?,settings=? WHERE record_id=?', [
    project,
    'bun',
    JSON.stringify({ docs: { protocol: 'orch-docs' } }),
    localProjectId,
  ])
  seedDefinitions(database, pin)
  const taskFlowClient = input.hosted
    ? setupHosted(database, input.project(), record, [], [], undefined, input.hosted)
    : undefined
  const change = await open(record, input.project(), pin)
  const cursor = change.number!
  const context = { session, taskFlowClient }
  const target = { project, workflow, mode, args, cursor, context }
  return {
    record,
    change,
    target,
    awaitQuestion: (caller = session, flowTakeoverNotice?: (line: string) => void) =>
      awaitWorkflowRuling(
        workflow,
        project,
        mode,
        args,
        question,
        { ...context, session: caller, flowTakeoverNotice },
        database,
        () => {},
        cursor,
      ),
    rule: (caller = session, fromOperator = false) =>
      ruleWorkflow(
        workflow,
        project,
        mode,
        args,
        answer,
        fromOperator,
        'cli',
        { ...context, session: caller },
        database,
        cursor,
      ),
    read: (caller: string) =>
      getWorkflowStepWithCursor(
        workflow,
        project,
        'first',
        args,
        mode,
        { ...context, session: caller },
        database,
        {},
        cursor,
      ),
    questions: () => questionsForWorkflowCursor(database, change.id),
    next: (selfRuling?: { channel: 'cli'; basis: string; ruling: string }) =>
      closeCursorResult(
        {
          ...target,
          action: 'next',
          note: 'Reviewed the option.',
          outcome: 'skip',
          evidence: { artifacts: [artifact] },
          floorPorts: { resolveCommit: () => artifact },
          selfRuling,
        },
        database,
      ),
  }
}

async function checkReads(database: Database, cursor: number, number: number) {
  const projected = { number, workflow_cursor_number: cursor, workflow_step_slug: 'first' }
  expect((await questionStore(database).read({ read: 'by-number', number })).items).toContainEqual(
    expect.objectContaining(projected),
  )
  expect(await questionsForSession(database, session)).toContainEqual(
    expect.objectContaining(projected),
  )
  expect(await openQuestionStages(database, session)).toContainEqual(
    expect.objectContaining({
      number: cursor,
      step_slug: 'first',
      open_question_record_id: expect.any(String),
    }),
  )
  const waiting = (await operatorWaiting(database)).find(({ id }) => id === cursor)
  expect(waiting?.answer_command).toContain(workflowCursorReference(cursor, waiting!.project!).cli)
  // Sign-in does not upload local flows, so their questions stay with them.
  for (const projectId of [null, fixtureProjectRecordId(database)])
    expect(localQuestionHistory(database, projectId)).toEqual([])
  const inbox = await queryInbox({ scope: 'cli-default', all: true }, database, session)
  expect(inbox.questions).toContainEqual(
    expect.objectContaining({
      question_id: number,
      flow_number: cursor,
      step: { n: 1, slug: 'first' },
    }),
  )
}

async function interrupt<T>(startFault: () => () => void, action: () => Promise<T>) {
  const clear = startFault()
  try {
    // The Postgres driver names the failed query and keeps the fault as its cause.
    const failure = await action().then(
      () => null,
      (error: Error) => `${error.message} ${(error.cause as Error | undefined)?.message ?? ''}`,
    )
    expect(failure).toContain('forced lifecycle move failure')
  } finally {
    clear()
  }
}

function questionTest(input: Contract) {
  return (
    name: string,
    action: (fixture: Awaited<ReturnType<typeof prepare>>, d: Database) => Promise<void>,
  ) =>
    test(name, async () => {
      const database = input.local?.() ?? migratedTestDatabase()
      try {
        await action(await prepare(input, database), database)
      } finally {
        if (input.hosted) {
          installRecordApiClient(null)
          database.close()
        }
      }
    })
}

export function flowQuestionContract(input: Contract) {
  const run = questionTest(input)
  run(
    'flow question retries both writes, appears in reads, fences a foreign session and continues',
    async (fixture, database) => {
      const { change, record } = fixture
      await interrupt(() => input.fault('lifecycle_stage_attempt', 'UPDATE'), fixture.awaitQuestion)
      const asked = await fixture.awaitQuestion()
      expect(await fixture.questions()).toHaveLength(1)
      await checkReads(database, change.number!, asked.questionId)
      await expect(fixture.rule('foreign')).rejects.toThrow(
        `held by session ${session} until ${change.leaseUntil}`,
      )
      expect((await fixture.questions())[0]?.answer).toBeNull()
      input.expire(change.id)
      await interrupt(() => input.fault('question', 'UPDATE'), fixture.rule)
      expect(await record.getLifecycleChange(change.id, destination)).toMatchObject({
        ownerSession: session,
        epoch: change.epoch + 1,
      })
      expect(await fixture.rule()).toMatchObject({ questionId: asked.questionId })
      expect(await fixture.questions()).toMatchObject([{ number: asked.questionId, answer }])
      const rulings = await questionStore(database).read({
        read: 'rulings',
        kind: 'all',
        limit: 100,
      })
      expect(rulings.items).toContainEqual(
        expect.objectContaining({
          number: asked.questionId,
          flow_number: change.number,
          flow_step: 'first',
        }),
      )
      expect(await fixture.next()).toMatchObject({ stepSlug: 'last' })
      expect(await fixture.questions()).toMatchObject([
        { workflow_step_ordinal: 1, workflow_step_slug: 'first' },
      ])
    },
  )

  leaseQuestionContract(input)
  taskQuestionContract(input)
  waitingFlowContract(run)
  interruptedFlowContract(input)
}

function taskQuestionContract(input: Contract) {
  const run = questionTest(input)
  run(
    'task question and ruling reads carry the flow number and original step',
    async (fixture, database) => {
      await fixture.awaitQuestion()
      const [asked] = await fixture.questions()
      await mutateQuestion(database, {
        id: String(asked?.record_id),
        intent: 'link',
        at: new Date().toISOString(),
        actorSession: session,
        reason: null,
        changes: { workflowTaskId: FLOW_QUESTION_TASK },
      })
      expect(await openQuestionsForMemberTasks(database, [FLOW_QUESTION_TASK])).toMatchObject([
        {
          workflow_cursor_number: fixture.target.cursor,
          workflow_step_slug: 'first',
        },
      ])
      await fixture.rule()
      expect(
        await questionTaskRulings(database, input.project(), FLOW_QUESTION_TASK, 5),
      ).toMatchObject([
        {
          flow_number: fixture.target.cursor,
          flow_step: 'first',
        },
      ])
    },
  )
}

function interruptedFlowContract(input: Contract) {
  const run = questionTest(input)
  run('a stopped ask leaves no open question once the step advances', async (fixture) => {
    await interrupt(() => input.fault('lifecycle_stage_attempt', 'UPDATE'), fixture.awaitQuestion)
    expect(await fixture.next()).toMatchObject({ stepSlug: 'last' })
    expect(await fixture.questions()).toMatchObject([{ close_reason: 'advanced-without-ruling' }])
  })

  run('an advance stopped at its question repeats on the same step', async (fixture) => {
    await fixture.awaitQuestion()
    await interrupt(() => input.fault('question', 'UPDATE'), fixture.next)
    expect(await fixture.next()).toMatchObject({ stepSlug: 'last' })
    expect(await fixture.questions()).toMatchObject([{ close_reason: 'advanced-without-ruling' }])
  })

  run('a refused ruling leaves the flow waiting', async (fixture) => {
    await fixture.awaitQuestion()
    const depth = process.env.BOTTEGA_DEPTH
    process.env.BOTTEGA_DEPTH = '1'
    try {
      await expect(fixture.rule(session, true)).rejects.toThrow('from a delegated child')
    } finally {
      if (depth === undefined) delete process.env.BOTTEGA_DEPTH
      else process.env.BOTTEGA_DEPTH = depth
    }
    const { items } = await fixture.record.listLifecycleAttempts(
      { changeId: fixture.change.id },
      destination,
    )
    expect(items).toMatchObject([{ step: 'first', status: 'waiting' }])
  })
}

function waitingFlowContract(run: ReturnType<typeof questionTest>) {
  run('flow abandon closes its waiting question', async (fixture, database) => {
    const asked = await fixture.awaitQuestion()
    await closeCursorResult(
      { ...fixture.target, action: 'abandon', reason: 'Stop here.', surface: 'cli' },
      database,
    )
    expect(await fixture.questions()).toMatchObject([
      { number: asked.questionId, close_reason: 'abandoned' },
    ])
  })

  run(
    'serving a waiting flow step closes its question and resumes the attempt',
    async (fixture, database) => {
      const asked = await fixture.awaitQuestion()
      await getWorkflowStepWithCursor(
        workflow,
        project,
        'first',
        args,
        mode,
        fixture.target.context,
        database,
        {},
        fixture.target.cursor,
      )
      expect(await fixture.questions()).toMatchObject([
        { number: asked.questionId, close_reason: 'advanced-without-ruling' },
      ])
    },
  )

  run('advancing a waiting flow closes the question on the prior step', async (fixture) => {
    const asked = await fixture.awaitQuestion()
    expect(await fixture.next()).toMatchObject({ stepSlug: 'last' })
    expect(await fixture.questions()).toMatchObject([
      { number: asked.questionId, close_reason: 'advanced-without-ruling' },
    ])
  })

  run('a self-ruling on a flow binds its answer before advancing', async (fixture, database) => {
    database.run(
      "UPDATE step_catalogue_version SET definition=json_set(definition,'$.steps[0].floor',json(?))",
      [JSON.stringify(['ruling'])],
    )
    const asked = await fixture.awaitQuestion()
    const advanced = await fixture.next({
      channel: 'cli',
      basis: 'The specification settles the option.',
      ruling: answer,
    })
    expect(advanced).toMatchObject({ selfRulingQuestionNumber: asked.questionId })
    expect(await fixture.questions()).toMatchObject([
      { number: asked.questionId, answer, answerer_kind: 'agent' },
    ])
  })
}

function leaseQuestionContract(input: Contract) {
  const run = questionTest(input)
  run('asking and ruling each take an expired flow lease', async (fixture, database) => {
    const { change, record } = fixture
    const lease = () => record.getLifecycleChange(change.id, destination)
    await expect(fixture.awaitQuestion('asker')).rejects.toThrow(
      `held by session ${session} until ${change.leaseUntil}`,
    )
    expect(await fixture.questions()).toEqual([])
    input.expire(change.id)
    const expired = await lease()
    const notices: string[] = []
    const asked = await fixture.awaitQuestion('asker', (line) => notices.push(line))
    expect(notices).toEqual([
      `Took over flow ${change.number} from session ${session}, whose hold ended at ${expired.leaseUntil}.`,
    ])
    const held = await lease()
    await expect(fixture.rule(session)).rejects.toThrow(
      `held by session asker until ${held.leaseUntil}`,
    )
    expect((await fixture.questions())[0]?.answer).toBeNull()
    input.expire(change.id)
    const expiredAsk = await lease()
    const read = await fixture.read('reader')
    expect(read.slug).toBe('first')
    expect(await lease()).toEqual(expiredAsk)
    expect(await fixture.questions()).toMatchObject([{ number: asked.questionId, answer: null }])
    const ruled = await fixture.rule('answerer')
    expect(ruled.questionId).toBe(asked.questionId)
    expect(ruled.summary).toContain(
      `Took over flow ${change.number} from session asker, whose hold ended at ${expiredAsk.leaseUntil}.`,
    )
    expect(await lease()).toMatchObject({ ownerSession: 'answerer', epoch: change.epoch + 2 })
    expect((await fixture.questions())[0]?.answer).toBe(answer)
    expect(await contextCursorOwner(`cursor:${change.id}`, database, project)).toEqual({
      project,
      session_id: 'answerer',
    })
  })
  run('a lease about to end is extended before a question is written', async (fixture) => {
    const { change, record } = fixture
    await record.renewLifecycleLease(
      change.id,
      { session, epoch: change.epoch, ttlSeconds: 30 },
      destination,
    )
    const notices: string[] = []
    await fixture.awaitQuestion(session, (line) => notices.push(line))
    const held = await record.getLifecycleChange(change.id, destination)
    expect(held).toMatchObject({ ownerSession: session, epoch: change.epoch + 1 })
    expect(Date.parse(held.leaseUntil!)).toBeGreaterThan(Date.now() + 60_000)
    expect(notices).toEqual([])
  })
}
