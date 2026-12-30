import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { writeMachineNames } from '../../../shared/machine-config.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
import type { ContextMomentPorts } from '../doc/context-moment-adapter.ts'
import { createDocsMcpServer } from './mcp.ts'

const SESSION = 'mcp-operator-tools-test'
let priorSession: string | undefined
let priorRunId: string | undefined

beforeEach(() => {
  priorSession = process.env.CLAUDE_CODE_SESSION_ID
  priorRunId = process.env.BOTTEGA_RUN_ID
  process.env.CLAUDE_CODE_SESSION_ID = SESSION
  delete process.env.BOTTEGA_RUN_ID
})

afterEach(() => {
  if (priorSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
  else process.env.CLAUDE_CODE_SESSION_ID = priorSession
  if (priorRunId === undefined) delete process.env.BOTTEGA_RUN_ID
  else process.env.BOTTEGA_RUN_ID = priorRunId
})

async function withClient<T>(
  run: (client: Client) => Promise<T>,
  contextMomentPorts?: ContextMomentPorts,
): Promise<T> {
  const server = createDocsMcpServer({ contextMomentPorts })
  const client = new Client({ name: 'orch-test', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  try {
    return await run(client)
  } finally {
    await client.close()
    await server.close()
  }
}

function addQuestion(runId: string, question: string, waiting = false): number {
  const at = new Date().toISOString()
  return (
    db()
      .query(
        `INSERT INTO question (number,record_id,run_record_id,asked_at,question,awaiting_operator_at)
         VALUES ((SELECT COALESCE(MAX(number),0)+1 FROM question),'${newRecordId()}',?,?,?,?) RETURNING number`,
      )
      .get(runId, at, question, waiting ? at : null) as { number: number }
  ).number
}

function bindRunToCursor(runId: string): void {
  db()
    .query("UPDATE run SET cursor_record_id=?,step_slug='test-step' WHERE record_id=?")
    .run(newRecordId(), runId)
}

describe('operator MCP tools', () => {
  test('list_open_questions returns session questions and operator-waiting items', async () => {
    const runId = addRun({
      agent: 'codex',
      job: 'file-question',
      status: 'asking',
      session: SESSION,
      repo: PLATFORM_SLUG,
    })
    const questionId = addQuestion(runId, 'Which shape?', true)
    const runNumber = (
      db().query('SELECT number FROM run WHERE record_id=?').get(runId) as {
        number: number
      }
    ).number

    let memberships = 0
    const api = createMemoryRecordApiClient()
    installRecordApiClient({
      ...api,
      async whoami() {
        memberships++
        return api.whoami()
      },
    })
    const result = await withClient((client) =>
      client.callTool({ name: 'list_open_questions', arguments: {} }),
    ).finally(() => installRecordApiClient(null))
    expect(memberships).toBe(0)

    expect(result.isError).not.toBe(true)
    expect(result.structuredContent).toMatchObject({
      questions: [{ question_id: questionId, answer_id: runNumber, can_answer: true }],
      waiting_on_operator: [{ kind: 'question', id: questionId, run_record_id: runId }],
    })
  })

  test('list_open_questions excludes a same-project foreign session and accepts no-project waiting items', async () => {
    const ownRun = addRun({
      agent: 'codex',
      job: 'file-question',
      status: 'asking',
      session: SESSION,
    })
    db().query('UPDATE run SET repo=NULL WHERE record_id=?').run(ownRun)
    const ownQuestion = addQuestion(ownRun, 'Owned without a project?', true)
    const foreignRun = addRun({
      agent: 'codex',
      job: 'file-question',
      status: 'asking',
      session: 'foreign-session',
      repo: PLATFORM_SLUG,
    })
    const foreignQuestion = addQuestion(foreignRun, 'Foreign question?')

    const result = await withClient((client) =>
      client.callTool({ name: 'list_open_questions', arguments: {} }),
    )

    expect(result.isError).not.toBe(true)
    expect(result.structuredContent).toMatchObject({
      questions: [{ question_id: ownQuestion }],
      waiting_on_operator: [{ id: ownQuestion, project: null }],
    })
    expect(JSON.stringify(result.structuredContent)).not.toContain(
      `"question_id":${foreignQuestion}`,
    )
  })

  test('answer_questions delivers through the in-process client and records the MCP channel', async () => {
    const runId = addRun({
      agent: 'codex',
      job: 'file-question',
      status: 'running',
      session: SESSION,
    })
    db().query('UPDATE run SET pid=? WHERE record_id=?').run(process.pid, runId)
    const questionId = addQuestion(runId, 'Which shape?')
    db()
      .query(`UPDATE question SET kind='choice',typed_options=?,jev_pick=? WHERE number=?`)
      .run(
        JSON.stringify([{ name: 'existing' }, { name: 'new' }]),
        JSON.stringify('existing'),
        questionId,
      )
    const runRecordId = (
      db().query('SELECT record_id FROM run WHERE record_id=?').get(runId) as { record_id: string }
    ).record_id
    db()
      .query("UPDATE run SET launch_key='DEV-2267',cursor_record_id=? WHERE record_id=?")
      .run(newRecordId(), runId)
    const questionRecordId = (
      db().query('SELECT record_id FROM question WHERE number=?').get(questionId) as {
        record_id: string
      }
    ).record_id

    const calls: string[] = []
    const result = await withClient(
      (client) =>
        client.callTool({
          name: 'answer_questions',
          arguments: {
            run_record_id: runRecordId.toUpperCase(),
            rulings: [
              {
                question_id: questionRecordId.toUpperCase(),
                value: 'existing',
                note: 'Use the existing shape.',
              },
            ],
          },
        }),
      {
        revision: async () => undefined,
        set: async (input) => {
          calls.push(`set ${input.kind} ${input.id} on ${input.task}`)
          return { ...input, holder: `task:${input.task}`, revision: 'revision', task: input.task }
        },
      } as ContextMomentPorts,
    )

    expect(result.isError).not.toBe(true)
    expect(result.structuredContent).toMatchObject({
      outcome: 'delivered-live',
      run_record_id: runId,
      run_number: expect.any(Number),
      resumed_number: null,
      resumed_record_id: null,
    })
    expect(calls).toEqual([`set position position-q${questionId} on DEV-2267`])
    expect((result.content as { text: string }[]).slice(1).map(({ text }) => text)).toEqual([
      `context: wrote position position-q${questionId} on DEV-2267`,
    ])
    expect(
      db()
        .query(
          'SELECT answer,answer_value,answered_by_kind,jev_agreed,answer_channel FROM question WHERE number=?',
        )
        .get(questionId),
    ).toEqual({
      answer: 'Use the existing shape.',
      answer_value: '"existing"',
      answered_by_kind: 'architect',
      jev_agreed: 1,
      answer_channel: 'mcp',
    })
  })

  test('answer_questions repairs a superseded asking turn before acting on its question', async () => {
    const root = addRun({
      agent: 'codex',
      job: 'file-question',
      status: 'ok',
      session: SESSION,
    })
    bindRunToCursor(root)
    const asking = addRun({
      agent: 'codex',
      job: 'file-question',
      status: 'asking',
      parent: root,
      turn: 2,
      session: SESSION,
    })
    addRun({
      agent: 'codex',
      job: 'file-question',
      status: 'ok',
      parent: root,
      turn: 3,
      session: SESSION,
    })
    const questionId = addQuestion(asking, 'Obsolete question?')

    const result = await withClient((client) =>
      client.callTool({
        name: 'answer_questions',
        arguments: {
          run_record_id: root,
          rulings: [{ question_id: questionId, ruling: 'Obsolete answer.' }],
        },
      }),
    )

    expect(result.isError).toBe(true)
    expect(db().query('SELECT status FROM run WHERE record_id=?').get(asking)).toEqual({
      status: 'ok',
    })
    expect(db().query('SELECT answer FROM question WHERE number=?').get(questionId)).toEqual({
      answer: null,
    })
    expect(
      db().query('SELECT COUNT(*) count FROM run WHERE parent_run_record_id=?').get(root),
    ).toEqual({ count: 2 })
  })

  test('answer_questions refuses a foreign machine run label without writing an answer', async () => {
    writeMachineNames({ shortName: 'mine', displayName: 'Mine' })
    const runId = addRun({
      agent: 'codex',
      job: 'file-question',
      status: 'asking',
      session: SESSION,
    })
    const questionId = addQuestion(runId, 'Which machine?')
    const runNumber = db()
      .query<{ number: number }, [string]>('SELECT number FROM run WHERE record_id=?')
      .get(runId)!.number

    const result = await withClient((client) =>
      client.callTool({
        name: 'answer_questions',
        arguments: {
          run_record_id: `other/r${runNumber}`,
          rulings: [{ question_id: questionId, ruling: 'Wrong machine.' }],
          record_only: true,
        },
      }),
    )

    expect(result.isError).toBe(true)
    expect((result.content as { text: string }[])[0]!.text).toContain(
      "acts only on this machine's (`mine`) rows",
    )
    expect(
      db().query('SELECT answer,answered_at FROM question WHERE number=?').get(questionId),
    ).toEqual({ answer: null, answered_at: null })
  })

  test('answer_questions refuses a keyed chain when the session holds no matching cursor', async () => {
    const runId = addRun({
      agent: 'codex',
      job: 'file-question',
      status: 'asking',
      session: SESSION,
    })
    db().query("UPDATE run SET launch_key='DEV-2417' WHERE record_id=?").run(runId)
    const questionId = addQuestion(runId, 'Which shape?')

    const result = await withClient((client) =>
      client.callTool({
        name: 'answer_questions',
        arguments: {
          run_record_id: runId,
          rulings: [{ question_id: questionId, ruling: 'Use the approved shape.' }],
        },
      }),
    )

    expect(result.isError).toBe(true)
    const message = (result.content as { text: string }[])[0]!.text
    expect(message).toContain(
      `${PLATFORM_SLUG} workflow compose plan-task --project run-fixture --arg key=DEV-2417`,
    )
    expect(message).toContain(
      `${PLATFORM_SLUG} workflow compose fix-defect --project run-fixture --arg key=DEV-2417`,
    )
    expect(message).toContain(
      `${PLATFORM_SLUG} workflow compose ship-task --project run-fixture --arg key=DEV-2417`,
    )
    expect(db().query('SELECT answer FROM question WHERE number=?').get(questionId)).toEqual({
      answer: null,
    })
  })

  test('answer_questions stores flag-shaped rulings verbatim and attributes only explicit operators', async () => {
    const literals = [
      '--file=/home/operator',
      '--file',
      '--from-operator',
      '--record-only',
      '--channel',
      '--channel=user',
      '--question=9',
    ]
    await withClient(async (client) => {
      for (const [index, ruling] of literals.entries()) {
        const runId = addRun({
          agent: 'codex',
          job: 'file-question',
          status: 'running',
          session: SESSION,
        })
        bindRunToCursor(runId)
        db().query('UPDATE run SET pid=? WHERE record_id=?').run(process.pid, runId)
        const questionId = addQuestion(runId, `Literal ${index}?`)
        const fromOperator = index === literals.length - 1

        const result = await client.callTool({
          name: 'answer_questions',
          arguments: {
            run_record_id: runId,
            rulings: [{ question_id: questionId, ruling }],
            from_operator: fromOperator,
          },
        })

        expect(result.isError).not.toBe(true)
        expect(
          db()
            .query('SELECT answer,answered_by,answer_channel FROM question WHERE number=?')
            .get(questionId),
        ).toEqual({
          answer: ruling,
          answered_by: fromOperator ? `operator via ${SESSION}` : SESSION,
          answer_channel: 'mcp',
        })
      }
    })
  })

  test('answer_questions accepts per-ruling operator attribution', async () => {
    const runId = addRun({
      agent: 'codex',
      job: 'file-question',
      status: 'running',
      session: SESSION,
    })
    bindRunToCursor(runId)
    db().query('UPDATE run SET pid=? WHERE record_id=?').run(process.pid, runId)
    const agent = addQuestion(runId, 'Agent question?')
    const operator = addQuestion(runId, 'Operator question?')

    const result = await withClient((client) =>
      client.callTool({
        name: 'answer_questions',
        arguments: {
          run_record_id: runId,
          rulings: [
            { question_id: agent, ruling: 'Agent ruling.' },
            { question_id: operator, ruling: "Person's ruling.", from_operator: true },
          ],
        },
      }),
    )

    expect(result.isError).not.toBe(true)
    expect(
      db()
        .query('SELECT answerer_kind FROM question WHERE run_record_id=? ORDER BY number')
        .all(runId),
    ).toEqual([{ answerer_kind: 'agent' }, { answerer_kind: 'operator' }])
  })

  test('answer_questions refuses command and per-ruling operator attribution together', async () => {
    const runId = addRun({
      agent: 'codex',
      job: 'file-question',
      status: 'running',
      session: SESSION,
    })
    db().query('UPDATE run SET pid=? WHERE record_id=?').run(process.pid, runId)
    const questionId = addQuestion(runId, 'Which attribution?')

    const result = await withClient((client) =>
      client.callTool({
        name: 'answer_questions',
        arguments: {
          run_record_id: runId,
          rulings: [
            {
              question_id: questionId,
              ruling: "Person's ruling.",
              from_operator: true,
            },
          ],
          from_operator: true,
        },
      }),
    )

    expect(result.isError).toBe(true)
    expect((result.content as { text: string }[])[0]!.text).toContain(
      'from_operator cannot be combined with rulings[].from_operator',
    )
    expect(db().query('SELECT answer FROM question WHERE number=?').get(questionId)).toEqual({
      answer: null,
    })
  })

  test('answer_questions returns the all questions open refusal as a tool error', async () => {
    const runId = addRun({
      agent: 'codex',
      job: 'file-question',
      status: 'asking',
      session: SESSION,
    })
    bindRunToCursor(runId)
    const first = addQuestion(runId, 'First question?')
    addQuestion(runId, 'Second question?')

    const result = await withClient((client) =>
      client.callTool({
        name: 'answer_questions',
        arguments: {
          run_record_id: runId,
          rulings: [{ question_id: first, ruling: 'Only one ruling.' }],
          record_only: true,
        },
      }),
    )

    expect(result.isError).toBe(true)
    expect((result.content as { text: string }[])[0]!.text).toContain(
      '2 question(s) open but 1 ruling(s) given',
    )
    expect(
      db().query('SELECT COUNT(*) count FROM question WHERE answered_at IS NOT NULL').get(),
    ).toEqual({ count: 0 })
  })

  test('overturn_ruling returns the full updated ruling status', async () => {
    const runId = addRun({
      agent: 'codex',
      job: 'file-question',
      status: 'asking',
      session: SESSION,
    })
    const questionId = addQuestion(runId, 'Which shape?')
    const answeredAt = new Date().toISOString()
    db()
      .query(
        `UPDATE question SET answer=?,answered_at=?,answered_by=?,answerer_kind=?,answer_channel=?
         WHERE number=?`,
      )
      .run('Original ruling.', answeredAt, SESSION, 'agent', 'cli', questionId)

    const result = await withClient((client) =>
      client.callTool({
        name: 'overturn_ruling',
        arguments: {
          question_id: questionId,
          because: 'The premise changed.',
          replacement: 'Use the replacement.',
        },
      }),
    )

    expect(result.isError).not.toBe(true)
    expect(result.structuredContent).toMatchObject({
      question_id: questionId,
      ruling_status: 'overturned',
      overturned_at: expect.any(String),
      overturned_by: SESSION,
      overturn_reason: 'The premise changed.',
      replacement: 'Use the replacement.',
    })
    expect(result.structuredContent).toMatchObject({ record_id: expect.any(String) })
  })

  test('file_ruling returns the recorded filing through the same service', async () => {
    const { createMemoryRecordApiClient, installRecordApiClient } = await import(
      '../../test/fixtures/record-api.ts'
    )
    const { upsertProject } = await import('../project/projects.ts')
    installRecordApiClient(createMemoryRecordApiClient())
    upsertProject({ recordId: newRecordId(), name: 'file-ruling-project', path: process.cwd() })
    const runId = addRun({
      agent: 'codex',
      job: 'file-question',
      status: 'ok',
      session: SESSION,
      repo: 'file-ruling-project',
    })
    const questionId = addQuestion(runId, 'Which shape?')
    db()
      .query(
        `UPDATE question SET answer=?,answered_at=?,answered_by=?,answerer_kind=?,answer_channel=?
         WHERE number=?`,
      )
      .run('Keep it.', new Date().toISOString(), SESSION, 'operator', 'cli', questionId)

    const result = await withClient((client) =>
      client.callTool({
        name: 'file_ruling',
        arguments: { question_id: questionId, as: 'doc' },
      }),
    )

    expect(result.isError).not.toBe(true)
    expect(result.structuredContent).toMatchObject({
      question_id: questionId,
      filed_as: 'doc',
      filed_ref: expect.stringMatching(/@/),
      filed_record_id: expect.any(String),
      filed_label: null,
      filed_at: expect.any(String),
    })
    expect(result.structuredContent).toMatchObject({ question_record_id: expect.any(String) })
    expect(db().query('SELECT filed_as FROM question WHERE number=?').get(questionId)).toEqual({
      filed_as: 'doc',
    })

    const workerRunId = addRun({
      agent: 'codex',
      job: 'file-question',
      status: 'ok',
      session: SESSION,
      repo: 'file-ruling-project',
    })
    const workerQuestionId = addQuestion(workerRunId, 'Which worker shape?')
    db()
      .query(
        `UPDATE question SET answer=?,answered_at=?,answered_by=?,answerer_kind=?,answer_channel=?
         WHERE number=?`,
      )
      .run('Keep it.', new Date().toISOString(), SESSION, 'operator', 'cli', workerQuestionId)
    process.env.BOTTEGA_RUN_ID = 'mcp-worker'
    const refused = await withClient((client) =>
      client.callTool({
        name: 'file_ruling',
        arguments: { question_id: workerQuestionId, as: 'doc' },
      }),
    )
    expect(refused.isError).toBe(true)
    expect(refused.content).toEqual([
      expect.objectContaining({ text: expect.stringContaining('a worker cannot file its ruling') }),
    ])
  })
})
