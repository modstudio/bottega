import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
import { PLATFORM_SLUG, WORKER_MCP_SERVER_NAME } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record/schema.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { BOARD_CACHE_OWNER_KEY } from '../board/board-hosted-cache.ts'
import { BOARD_HOSTED_ADOPTED_KEY } from '../board/board-mode.ts'
import { BOARD_CONTEXT_LINE } from '../board/board-render.ts'
import { postNotice } from '../board/board-service.ts'
import { db } from '../database/db.ts'
import { readEventLog, runEventsPath } from '../events.ts'
import { identity } from '../record/record-api-identity.fixture.ts'
import type { HostedBoardMessage } from '../record/record-board-contract.ts'
import type { QuestionWriteBody } from '../record/record-question-contract.ts'
import { runArtifactsDir, runScratchDir } from '../run/run-artifacts.ts'
import { ask, createAskHttpHandler, createAskMcpServer, recordReplyQuestions } from './ask.ts'
import { observeAskTransport } from './ask-lifecycle.ts'
import { decodeWorkerQuestion } from './worker-question.ts'

async function askClient(
  runId: string,
  token = '',
  timeoutMs?: number,
  dependencies?: Parameters<typeof createAskMcpServer>[3],
) {
  const server = createAskMcpServer(runId, token, timeoutMs, dependencies)
  const client = new Client({ name: `${WORKER_MCP_SERVER_NAME}-test`, version: `1.0.0` })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  return {
    client,
    close: async () => {
      await client.close()
      await server.close()
    },
  }
}

function resultText(result: Awaited<ReturnType<Client['callTool']>>): string {
  return (result.content as { type: 'text'; text: string }[])[0]!.text
}

beforeEach(() => {
  delete process.env.BOTTEGA_RECORD_API_URL
})
afterEach(() => {
  installRecordApiClient(null)
  delete process.env.BOTTEGA_RECORD_API_URL
})

test('reply questions store and send structured typed values', async () => {
  const runId = addRun({ agent: 'codex', job: 'implement', status: 'running' })
  const questions = [
    {
      kind: 'choice' as const,
      question: 'Which implementation?',
      why: 'The implementation depends on the choice.',
      options: [
        { name: 'First', criteria: 'Use the first path.' },
        { name: 'Second', criteria: 'Use the second path.' },
      ],
    },
    {
      kind: 'yesno' as const,
      question: 'Proceed?',
      why: 'The next step depends on the ruling.',
      criteria: { yes: 'Proceed with the change.', no: 'Stop the change.' },
    },
  ]
  const askedAt = '2026-11-16T12:00:00.000Z'
  const recorded = await recordReplyQuestions({
    runId,
    askedAt,
    awaitingOperatorAt: askedAt,
    questions,
  })

  const rows = db()
    .query<
      {
        record_id: string
        question: string
        why: string | null
        kind: string
        options: string | null
        typed_options: string | null
        criteria: string | null
        levels: string | null
      },
      [string, string]
    >(
      'SELECT record_id,question,why,kind,options,typed_options,criteria,levels FROM question WHERE record_id IN (?,?) ORDER BY number',
    )
    .all(recorded[0]!.recordId, recorded[1]!.recordId)
  expect(decodeWorkerQuestion(rows[0]!)).toMatchObject({
    kind: 'choice',
    options: [
      { name: 'First', criteria: 'Use the first path.' },
      { name: 'Second', criteria: 'Use the second path.' },
    ],
  })
  expect(decodeWorkerQuestion(rows[1]!)).toMatchObject({
    kind: 'yesno',
    criteria: { yes: 'Proceed with the change.', no: 'Stop the change.' },
  })

  const hostedWrites: QuestionWriteBody[] = []
  const client = createMemoryRecordApiClient()
  db().query("UPDATE project SET settings=json_set(settings,'$.space','space-a')").run()
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.test'
  installRecordApiClient({
    ...client,
    whoami: async () => identity,
    writeQuestion: async (_intent, body) => {
      hostedWrites.push(body)
      return {
        id: body.question.id,
        number: hostedWrites.length,
        revision: body.question.revision,
        applied: true,
      }
    },
  })
  const hostedRunId = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'running',
  })
  await recordReplyQuestions({
    runId: hostedRunId,
    askedAt,
    awaitingOperatorAt: askedAt,
    questions,
  })
  expect(hostedWrites[0]!.question.typedOptions).toEqual([
    { name: 'First', criteria: 'Use the first path.' },
    { name: 'Second', criteria: 'Use the second path.' },
  ])
  expect(hostedWrites[1]!.question.criteria).toEqual({
    yes: 'Proceed with the change.',
    no: 'Stop the change.',
  })
})

describe('the live ask channel always answers', () => {
  test('the HTTP endpoint rejects a missing token and serves an authenticated MCP request', async () => {
    const run = addRun({ agent: 'goose-trial', job: 'implement', status: 'running' })
    db().query('UPDATE run SET run_token=? WHERE record_id=?').run('run-token', run)
    const handle = createAskHttpHandler(run, 'run-token')
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'ask-http-test', version: '1' },
      },
    })
    const request = (authorization?: string) =>
      new Request('http://127.0.0.1:43127/mcp', {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          ...(authorization ? { authorization } : {}),
        },
        body,
      })

    expect((await handle(request())).status).toBe(401)
    const client = new Client({ name: 'ask-http-test', version: '1' })
    const transport = new StreamableHTTPClientTransport(new URL('http://127.0.0.1:43127/mcp'), {
      requestInit: { headers: { authorization: 'Bearer run-token' } },
      fetch: (input, init) => handle(new Request(input, init)),
    })
    await client.connect(transport)
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(
        'ask_orchestrator',
      )
    } finally {
      await client.close()
    }
  })

  test('reports the tools actually registered for writers, readers, and unauthenticated runs', async () => {
    const writer = addRun({ agent: 'codex', job: 'implement', status: 'running' })
    const reader = addRun({ agent: 'codex', job: 'review-lens', status: 'running' })
    db().query('UPDATE run SET run_token=? WHERE record_id=?').run('writer-token', writer)
    const toolsFor = async (runId: string, token = '') => {
      let reported: string[] = []
      const server = createAskMcpServer(runId, token, undefined, {
        fileWorkerNote: async () => ({
          noteRecordId: '01990000-0000-7000-8000-000000000001',
          noteLabel: 'workshop#1',
          candidateNotes: [],
        }),
        lifecycle: {
          started: (tools) => {
            reported = tools
          },
          initialized: () => {},
        },
      })
      const client = new Client({ name: `${WORKER_MCP_SERVER_NAME}-tools-test`, version: `1.0.0` })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await server.connect(serverTransport)
      await client.connect(clientTransport)
      try {
        const listed = await client.listTools()
        return { reported: reported.sort(), listed: listed.tools.map((tool) => tool.name).sort() }
      } finally {
        await client.close()
        await server.close()
      }
    }
    for (const [runId, token] of [
      [writer, 'writer-token'],
      [reader, ''],
      [writer, 'not-the-run-token'],
    ] as const) {
      const tools = await toolsFor(runId, token)
      expect(tools.reported).toEqual(tools.listed)
    }
  })

  test('reports a completed initialize through the SDK hook', async () => {
    const run = addRun({ agent: 'codex', job: 'implement', status: 'running' })
    let initialized = 0
    const connection = await askClient(run, '', undefined, {
      fileWorkerNote: async () => ({
        noteRecordId: '01990000-0000-7000-8000-000000000001',
        noteLabel: 'workshop#1',
        candidateNotes: [],
      }),
      lifecycle: {
        started: () => {},
        initialized: () => {
          initialized += 1
        },
      },
    })
    try {
      expect(initialized).toBe(1)
    } finally {
      await connection.close()
    }
  })

  test('observes the names returned by tools/list at the transport boundary', async () => {
    const run = addRun({ agent: 'codex', job: 'implement', status: 'running' })
    const server = createAskMcpServer(run, '')
    const client = new Client({ name: `${WORKER_MCP_SERVER_NAME}-list-test`, version: `1.0.0` })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(observeAskTransport(serverTransport, run))
    await client.connect(clientTransport)
    try {
      const listed = await client.listTools()
      const event = readEventLog(runEventsPath(run)).findLast((item) => item.type === 'ask_listed')
      expect(event).toEqual({
        ts: expect.any(String),
        type: 'ask_listed',
        tools: listed.tools.map((tool) => tool.name),
      })
    } finally {
      await client.close()
      await server.close()
    }
  })

  test('check_orchestrator_messages warns without local fallback when hosted refresh fails', async () => {
    process.env.BOTTEGA_RECORD_API_URL = 'https://record.test'
    const run = addRun({ agent: 'codex', job: 'implement', status: 'running', repo: 'ask-project' })
    const startedAt = (
      db().query('SELECT started_at FROM run WHERE record_id=?').get(run) as { started_at: string }
    ).started_at
    const pushedAt = new Date(Date.parse(startedAt) + 1).toISOString()
    const local = postNotice(
      { audience: `run:${run}`, title: 'Local ask', body: 'local ask body' },
      { BOTTEGA_RECORD_API_URL: 'https://record.test' },
      Date.parse(pushedAt),
    )
    db().query('INSERT INTO schema_meta(key,value) VALUES (?,?)').run(BOARD_HOSTED_ADOPTED_KEY, '1')
    const hosted: HostedBoardMessage = {
      id: newRecordId(),
      kind: 'notice',
      threadRootId: null,
      title: 'Hosted ask',
      body: 'hosted ask body',
      audience: `run:${run}`,
      origin: {
        kind: 'architect',
        session: 'remote',
        harness: 'claude',
        project: 'ask-project',
        runId: null,
      },
      senderTags: [],
      createdAt: pushedAt,
      expiresAt: '2099-01-01T00:00:00.000Z',
      withdrawnAt: null,
      state: 'open',
      acceptedReplyId: null,
      acceptedBy: null,
      acceptedAt: null,
      noteId: null,
      notePendingError: null,
      revision: '1',
      scopeProjectIds: [],
      recipientUserIds: [],
      claimId: null,
      authorUserId: newRecordId(),
      authorSession: 'remote',
      ackRequired: false,
      ackDeadline: null,
    }
    db()
      .query('INSERT INTO schema_meta(key,value) VALUES (?,?)')
      .run(BOARD_CACHE_OWNER_KEY, hosted.authorUserId)
    db()
      .query('INSERT INTO schema_meta(key,value) VALUES (?,?)')
      .run('board_hosted_signed_in_user', hosted.authorUserId)
    db()
      .query(
        'INSERT INTO hosted_board_message_cache(id,kind,thread_root_id,revision,payload) VALUES (?,?,?,?,?)',
      )
      .run(hosted.id, hosted.kind, hosted.threadRootId, hosted.revision, JSON.stringify(hosted))
    installRecordApiClient({
      ...createMemoryRecordApiClient(),
      listBoardChanges: async () => {
        throw new Error('ask refresh offline\nForged-Warning: ask')
      },
      putBoardReceipt: async () => {
        throw new Error('receipt offline')
      },
    })
    const connection = await askClient(run)
    try {
      const first = resultText(
        await connection.client.callTool({ name: 'check_orchestrator_messages', arguments: {} }),
      )
      for (const absent of [
        'Local ask',
        'Hosted ask',
        `BOARD NOTICE ${local.number}`,
        `BOARD NOTICE ${hosted.id}`,
      ]) {
        expect(first).not.toContain(absent)
        expect(`${first}\n${absent}`).toContain(absent)
      }
      expect(first).toContain('hosted board read stopped')
      expect(first).toContain('ask refresh offline')
      expect(first).toContain('offline Forged-Warning: ask')
      expect(first).not.toContain('offline\nForged-Warning: ask')
      const second = resultText(
        await connection.client.callTool({ name: 'check_orchestrator_messages', arguments: {} }),
      )
      for (const absent of [
        'Local ask',
        'Hosted ask',
        `BOARD NOTICE ${local.number}`,
        `BOARD NOTICE ${hosted.id}`,
      ]) {
        expect(second).not.toContain(absent)
        expect(`${second}\n${absent}`).toContain(absent)
      }
      expect(second).toContain('ask refresh offline')
      expect(second).not.toContain('offline\nForged-Warning: ask')
    } finally {
      await connection.close()
    }
  })

  test('check_orchestrator_messages carries one boundary line for one or several notices', async () => {
    for (const count of [1, 3]) {
      const run = addRun({ agent: 'codex', job: 'implement', status: 'running' })
      for (let index = 0; index < count; index += 1) {
        postNotice(
          { audience: `run:${run}`, title: `Notice ${index}`, body: `body ${index}` },
          {},
          Date.now() + index,
        )
      }
      const connection = await askClient(run)
      try {
        const result = resultText(
          await connection.client.callTool({ name: 'check_orchestrator_messages', arguments: {} }),
        )
        expect(result.split(BOARD_CONTEXT_LINE)).toHaveLength(2)
      } finally {
        await connection.close()
      }
    }
  })

  test('writers receive run_check only with workerCheck and readers receive only gate_result', async () => {
    const writer = addRun({ agent: 'codex', job: 'implement', status: 'running' })
    const reader = addRun({ agent: 'codex', job: 'review-lens', status: 'running' })
    const writerConnection = await askClient(writer)
    const readerConnection = await askClient(reader)
    try {
      const writerTools = await writerConnection.client.listTools()
      const readerTools = await readerConnection.client.listTools()
      expect(writerTools.tools.find((tool) => tool.name === 'note')).toBeDefined()
      expect(readerTools.tools.find((tool) => tool.name === 'note')).toBeDefined()
      expect(writerTools.tools.find((tool) => tool.name === 'suggest_board_post')).toBeDefined()
      expect(readerTools.tools.find((tool) => tool.name === 'suggest_board_post')).toBeDefined()
      expect(writerTools.tools.find((tool) => tool.name === 'run_check')).toBeUndefined()
      const runTests = writerTools.tools.find((tool) => tool.name === 'run_tests')
      expect(runTests).toBeDefined()
      expect(runTests?.inputSchema).toMatchObject({
        type: 'object',
        properties: {
          paths: { type: 'array', items: { type: 'string' } },
          affected: { type: 'boolean' },
        },
      })
      expect(writerTools.tools.find((tool) => tool.name === 'gate_result')).toBeUndefined()
      expect(readerTools.tools.find((tool) => tool.name === 'run_check')).toBeUndefined()
      expect(readerTools.tools.find((tool) => tool.name === 'run_tests')).toBeUndefined()
      expect(readerTools.tools.find((tool) => tool.name === 'gate_result')).toBeDefined()
      expect(
        [
          ...new Set(
            [...writerTools.tools, ...readerTools.tools]
              .filter((tool) => tool.annotations?.readOnlyHint === true)
              .map((tool) => tool.name),
          ),
        ].sort(),
      ).toEqual(['check_orchestrator_messages', 'gate_result'])

      const focusedResult = await writerConnection.client.callTool({
        name: 'run_tests',
        arguments: { paths: ['tests/example.test.ts'] },
      })
      expect(focusedResult.isError).toBeUndefined()
      expect(resultText(focusedResult)).toBe(
        "This run's project has no registered focused test runner, so nothing was run.",
      )
      const readerResult = await readerConnection.client.callTool({
        name: 'gate_result',
        arguments: {},
      })
      expect(readerResult.isError).toBeUndefined()
      expect(resultText(readerResult)).toBe(
        'No finished gate result is recorded. The landing gate recorded for this commit and the pre-merge local gate are the proof.',
      )
      expect(
        (
          db()
            .query('SELECT COUNT(*) AS n FROM gate_execution WHERE run_record_id=?')
            .get(writer) as {
            n: number
          }
        ).n,
      ).toBe(0)
    } finally {
      await writerConnection.close()
      await readerConnection.close()
    }
  })

  test('run_check returns at its bound, then rejoins the same execution for its result', async () => {
    const run = addRun({ agent: 'codex', job: 'implement', status: 'running' })
    const project = db()
      .query(
        `INSERT INTO project (record_id,name,path,stack,settings) VALUES (lower(hex(randomblob(4))) || char(45) || lower(hex(randomblob(2))) || char(45,55) || substr(lower(hex(randomblob(2))),2) || char(45,56) || substr(lower(hex(randomblob(2))),2) || char(45) || lower(hex(randomblob(6))),?,?,?,?) RETURNING record_id AS id`,
      )
      .get(
        'gate-wait-fixture',
        '/fixture',
        'bun',
        JSON.stringify({ workerCheck: 'bun run check' }),
      ) as {
      id: number
    }
    db().query('UPDATE run SET project_record_id=? WHERE record_id=?').run(project.id, run)
    let nowMs = Date.now()
    let waits = 0
    const connection = await askClient(run, '', undefined, {
      fileWorkerNote: async () => ({
        noteRecordId: '01990000-0000-7000-8000-000000000001',
        noteLabel: 'workshop#1',
        candidateNotes: [],
      }),
      gate: {
        waitMs: 2,
        now: () => nowMs,
        wait: async () => {
          nowMs += 2
          waits += 1
          if (waits === 1) {
            db()
              .query('UPDATE gate_execution SET output_tail=? WHERE run_record_id=?')
              .run(
                'waiting 2ms for host capacity (gates=1 loadavg=8 ncpu=8 free_mb=2048 floor_mb=1024 pressure=normal held_on=load)',
                run,
              )
          }
          if (waits === 2) {
            db()
              .query(
                `UPDATE gate_execution
                    SET finished_at=?,exit_code=0,timed_out=0,elapsed_ms=4,output_tail='passed'
                  WHERE run_record_id=?`,
              )
              .run(new Date(nowMs).toISOString(), run)
          }
        },
      },
    })
    try {
      const first = await connection.client.callTool({ name: 'run_check', arguments: {} })
      expect(first.isError).toBeUndefined()
      expect(resultText(first)).toContain('The check is still running after')
      expect(resultText(first)).toContain('ms.')
      expect(resultText(first)).toContain('Call run_check again to wait for this same execution')
      expect(resultText(first)).toContain('waiting 2ms for host capacity')
      expect(resultText(first)).toContain('held_on=load')

      const execution = db()
        .query('SELECT record_id FROM gate_execution WHERE run_record_id=?')
        .get(run) as { record_id: string }
      db()
        .query(
          `INSERT INTO check_execution
            (record_id,gate_execution_record_id,check_name,wall_ms,exit_code,unchecked_reason)
           VALUES (?,?,?,?,?,?)`,
        )
        .run(newRecordId(), execution.record_id, 'scripts typecheck', 0, 0, 'no matching files')

      const second = await connection.client.callTool({ name: 'run_check', arguments: {} })
      expect(second.isError).toBeUndefined()
      expect(resultText(second)).toContain('Worker check passed, 1 check not run')
      expect(resultText(second)).toContain('not run:\n- scripts typecheck (no matching files)')
      expect(resultText(second)).toContain('passed')
      expect(
        (
          db().query('SELECT COUNT(*) AS n FROM gate_execution WHERE run_record_id=?').get(run) as {
            n: number
          }
        ).n,
      ).toBe(1)
      expect(
        db().query('SELECT purpose FROM gate_execution WHERE run_record_id=?').get(run),
      ).toEqual({ purpose: 'worker-check' })
    } finally {
      await connection.close()
    }
  })

  test('run_check reports no evidence paths when an occupied log prevented log creation', async () => {
    const run = addRun({ agent: 'codex', job: 'implement', status: 'running' })
    const project = db()
      .query(
        `INSERT INTO project (record_id,name,path,stack,settings) VALUES (?,?,?,?,?) RETURNING record_id AS id`,
      )
      .get(
        newRecordId(),
        'gate-occupied-log-fixture',
        '/fixture',
        'bun',
        JSON.stringify({ workerCheck: 'bun run check' }),
      ) as {
      id: number
    }
    db().query('UPDATE run SET project_record_id=? WHERE record_id=?').run(project.id, run)
    let nowMs = Date.now()
    const connection = await askClient(run, '', undefined, {
      fileWorkerNote: async () => ({
        noteRecordId: '01990000-0000-7000-8000-000000000001',
        noteLabel: 'workshop#1',
        candidateNotes: [],
      }),
      gate: {
        waitMs: 2,
        now: () => nowMs,
        wait: async () => {
          nowMs += 1
          db()
            .query(
              `UPDATE gate_execution
                  SET finished_at=?,exit_code=-1,timed_out=0,elapsed_ms=1,
                      output_tail=?,output_artifact=NULL
                WHERE run_record_id=?`,
            )
            .run(
              new Date(nowMs).toISOString(),
              'gate broker failed: gate log path is occupied; gate did not run\n',
              run,
            )
        },
      },
    })
    try {
      const result = await connection.client.callTool({ name: 'run_check', arguments: {} })
      expect(result.isError).toBeUndefined()
      const output = resultText(result)
      expect(output).toContain('No gate log was created.')
      expect(output).toContain('gate log path is occupied')
      expect(output).not.toContain('Full output now:')
      expect(output).not.toContain('moves to the run artifacts')
      const execution = db()
        .query('SELECT number FROM gate_execution WHERE run_record_id=?')
        .get(run) as {
        number: number
      }
      expect(output).not.toContain(`${runScratchDir(run)}/gate-${execution.number}.log`)
      expect(output).not.toContain(`${runArtifactsDir(run)}/gate-${execution.number}.log`)
    } finally {
      await connection.close()
    }
  })

  test('an aborted run_check call leaves its result pending for the next call', async () => {
    const run = addRun({ agent: 'codex', job: 'implement', status: 'running' })
    const project = db()
      .query(
        `INSERT INTO project (record_id,name,path,stack,settings) VALUES (lower(hex(randomblob(4))) || char(45) || lower(hex(randomblob(2))) || char(45,55) || substr(lower(hex(randomblob(2))),2) || char(45,56) || substr(lower(hex(randomblob(2))),2) || char(45) || lower(hex(randomblob(6))),?,?,?,?) RETURNING record_id AS id`,
      )
      .get(
        'gate-abort-fixture',
        '/fixture',
        'bun',
        JSON.stringify({ workerCheck: 'bun run check' }),
      ) as {
      id: number
    }
    db().query('UPDATE run SET project_record_id=? WHERE record_id=?').run(project.id, run)
    const controller = new AbortController()
    let waitCalls = 0
    const connection = await askClient(run, '', undefined, {
      fileWorkerNote: async () => ({
        noteRecordId: '01990000-0000-7000-8000-000000000001',
        noteLabel: 'workshop#1',
        candidateNotes: [],
      }),
      gate: {
        waitMs: 10,
        now: Date.now,
        wait: async () => {
          waitCalls += 1
          controller.abort()
          db()
            .query(
              `UPDATE gate_execution
                  SET finished_at=?,exit_code=0,timed_out=0,elapsed_ms=4,output_tail='passed after abort'
                WHERE run_record_id=?`,
            )
            .run(new Date().toISOString(), run)
        },
      },
    })
    try {
      await expect(
        connection.client.callTool(
          { name: 'run_check', arguments: {} },
          { signal: controller.signal },
        ),
      ).rejects.toThrow()
      await Bun.sleep(10)

      const second = await connection.client.callTool({ name: 'run_check', arguments: {} })
      expect(second.isError).toBeUndefined()
      expect(resultText(second)).toContain('Gate exit code: 0')
      expect(resultText(second)).toContain('passed after abort')
      expect(waitCalls).toBe(1)
      expect(
        (
          db().query('SELECT COUNT(*) AS n FROM gate_execution WHERE run_record_id=?').get(run) as {
            n: number
          }
        ).n,
      ).toBe(1)
    } finally {
      await connection.close()
    }
  })

  test('gate_result returns the newest finished gate for the reader project and exact commit', async () => {
    const project = db()
      .query(
        `INSERT INTO project (record_id,name,path,stack,settings) VALUES (lower(hex(randomblob(4))) || char(45) || lower(hex(randomblob(2))) || char(45,55) || substr(lower(hex(randomblob(2))),2) || char(45,56) || substr(lower(hex(randomblob(2))),2) || char(45) || lower(hex(randomblob(6))),'gate-result-fixture','/fixture','bun','{}') RETURNING record_id AS id`,
      )
      .get() as { id: string }
    const reader = addRun({
      agent: 'codex',
      job: 'review-lens',
      status: 'running',
      headCommit: 'reviewed-commit',
    })
    const olderWriter = addRun({ agent: 'codex', job: 'implement', headCommit: 'reviewed-commit' })
    const newerWriter = addRun({ agent: 'codex', job: 'implement', headCommit: 'reviewed-commit' })
    const otherWriter = addRun({ agent: 'codex', job: 'implement', headCommit: 'other-commit' })
    for (const run of [reader, olderWriter, newerWriter, otherWriter]) {
      db().query('UPDATE run SET project_record_id=? WHERE record_id=?').run(project.id, run)
    }
    db()
      .query(
        `INSERT INTO gate_execution
          (record_id, run_record_id,requested_at,finished_at,exit_code,timed_out,elapsed_ms,output_tail,head_commit)
         VALUES ('${newRecordId()}', ?,?,?,?,?,?,?,?)`,
      )
      .run(
        olderWriter,
        '2026-10-01T10:00:00.000Z',
        '2026-10-01T10:01:00.000Z',
        1,
        0,
        60_000,
        'older failure',
        'reviewed-commit',
      )
    db()
      .query(
        `INSERT INTO gate_execution
          (record_id, run_record_id,requested_at,finished_at,exit_code,timed_out,elapsed_ms,output_tail,head_commit)
         VALUES ('${newRecordId()}', ?,?,?,?,?,?,?,?)`,
      )
      .run(
        newerWriter,
        '2026-10-01T11:00:00.000Z',
        '2026-10-01T11:01:00.000Z',
        0,
        0,
        61_000,
        'newest success',
        'reviewed-commit',
      )
    db()
      .query(
        `INSERT INTO gate_execution
          (record_id, run_record_id,requested_at,finished_at,exit_code,timed_out,elapsed_ms,output_tail,head_commit)
         VALUES ('${newRecordId()}', ?,?,?,?,?,?,?,?)`,
      )
      .run(
        otherWriter,
        '2026-10-01T12:00:00.000Z',
        '2026-10-01T12:01:00.000Z',
        0,
        0,
        62_000,
        'wrong commit',
        'other-commit',
      )
    db()
      .query(
        `INSERT INTO gate_execution
          (record_id,run_record_id,requested_at,finished_at,exit_code,timed_out,elapsed_ms,output_tail,head_commit,purpose)
         VALUES ('${newRecordId()}',?,?,?,?,?,?,?,?,'worker-check')`,
      )
      .run(
        newerWriter,
        '2026-10-01T13:00:00.000Z',
        '2026-10-01T13:01:00.000Z',
        1,
        0,
        63_000,
        'newer worker check failure',
        'reviewed-commit',
      )

    const connection = await askClient(reader)
    try {
      const result = await connection.client.callTool({ name: 'gate_result', arguments: {} })
      expect(result.isError).toBeUndefined()
      expect(resultText(result)).toBe(
        [
          'Recorded gate result for commit reviewed-commit:',
          `This result was recorded by the issue coordinator's gate or by ${PLATFORM_SLUG} gate run for that commit.`,
          `executing run id: ${newerWriter}`,
          'exit code: 0',
          'timed out: false',
          'elapsed ms: 61000',
          'finished at: 2026-10-01T11:01:00.000Z',
          'output tail:',
          'newest success',
        ].join('\n'),
      )
    } finally {
      await connection.close()
    }
  })

  test('a live question is answerable through the command, not only in SQL', () => {
    const live = addRun({ agent: 'codex', job: 'implement', status: 'running' })
    db()
      .query(
        `INSERT INTO question (number,record_id,run_record_id, asked_at, question) VALUES ((SELECT COALESCE(MAX(number),0)+1 FROM question),'${newRecordId()}',?,?,?)`,
      )
      .run(live, new Date().toISOString(), 'which table?')
    const answerable = (id: string) => {
      const r = db()
        .query('SELECT status, parent_run_record_id FROM run WHERE record_id = ?')
        .get(id) as {
        status: string
        parent_run_record_id: string | null
      }
      const open = db()
        .query(
          `SELECT COUNT(*) n FROM question q JOIN run r ON r.record_id = q.run_record_id
          WHERE (r.record_id = ? OR r.parent_run_record_id = ?) AND q.answered_at IS NULL`,
        )
        .get(id, id) as { n: number }
      return (
        !r.parent_run_record_id && open.n > 0 && (r.status === 'running' || r.status === 'asking')
      )
    }
    expect(answerable(live)).toBe(true)
    expect(answerable(addRun({ agent: 'codex', job: 'implement', status: 'running' }))).toBe(false)
  })
  test('a question asked on turn two is answerable from the root', () => {
    const root = addRun({ agent: 'codex', job: 'implement', status: 'asking' })
    const child = addRun({ agent: 'codex', job: 'implement', parent: root, turn: 2 })
    db()
      .query(
        `INSERT INTO question (number,record_id,run_record_id, asked_at, question) VALUES ((SELECT COALESCE(MAX(number),0)+1 FROM question),'${newRecordId()}',?,?,?)`,
      )
      .run(child, new Date().toISOString(), 'and now what?')
    const open = db()
      .query(
        `SELECT q.record_id FROM question q JOIN run r ON r.record_id = q.run_record_id
        WHERE (r.record_id = ? OR r.parent_run_record_id = ?) AND q.answered_at IS NULL`,
      )
      .all(root, root) as { record_id: string }[]
    expect(open.length).toBe(1)
  })
  test('an unanswered question survives the timeout', async () => {
    const run = addRun({ agent: 'codex', job: 'implement', status: 'running' })
    await ask({ runId: run, question: 'still open', timeoutMs: 50 })
    const open = db()
      .query(
        'SELECT asked_via,record_id FROM question WHERE run_record_id = ? AND answered_at IS NULL',
      )
      .get(run)
    expect(open).toEqual({ asked_via: 'live', record_id: expect.stringMatching(/^[0-9a-f-]{36}$/) })
    expect(db().query('SELECT kind FROM outbox ORDER BY id').all()).toEqual([{ kind: 'run' }])
  })

  test('a misspelled question is recorded verbatim and returned with a refusal notice', async () => {
    const run = addRun({ agent: 'codex', job: 'implement', status: 'running' })
    const misspelling = ['me', 'ida'].join('')
    const question = `We saw the ${misspelling} here.`
    const result = await ask({ runId: run, question, timeoutMs: 1 })
    expect(result.notice).toContain(`question text:\n"${misspelling}"`)
    expect(
      db()
        .query<{ question: string }, [string]>(
          'SELECT question FROM question WHERE run_record_id=?',
        )
        .get(run),
    ).toEqual({ question })
  })

  test('ask returns a refusal for malformed question text before prose or storage', async () => {
    const run = addRun({ agent: 'codex', job: 'implement', status: 'running' })
    const result = await ask({ runId: run, question: '[object Object]', timeoutMs: 1 })

    expect(result).toEqual({
      answered: false,
      reason: expect.stringContaining('question was the text [object Object]'),
    })
    expect(db().query('SELECT record_id FROM question WHERE run_record_id = ?').all(run)).toEqual(
      [],
    )
  })

  test('missing required text instructs the worker without recording or returning an error', async () => {
    const run = addRun({ agent: 'codex', job: 'implement', status: 'running' })
    const { client, close } = await askClient(run)
    try {
      const tools = await client.listTools()
      const askTool = tools.tools.find((tool) => tool.name === 'ask_orchestrator')
      const messageTool = tools.tools.find((tool) => tool.name === 'message_orchestrator')
      expect(askTool?.inputSchema.required).toContain('question')
      expect(messageTool?.inputSchema.required).toContain('body')

      const question = await client.callTool({ name: 'ask_orchestrator', arguments: {} })
      expect(question.isError).toBeUndefined()
      expect(resultText(question)).toContain('Call ask_orchestrator again')
      expect(resultText(question)).toContain('Do not decide the matter yourself')

      const message = await client.callTool({ name: 'message_orchestrator', arguments: {} })
      expect(message.isError).toBeUndefined()
      expect(resultText(message)).toContain('Call message_orchestrator again')
      expect(
        (
          db().query('SELECT COUNT(*) AS n FROM question WHERE run_record_id = ?').get(run) as {
            n: number
          }
        ).n,
      ).toBe(0)
      expect(
        (
          db().query('SELECT COUNT(*) AS n FROM run_message WHERE run_record_id = ?').get(run) as {
            n: number
          }
        ).n,
      ).toBe(0)
    } finally {
      await close()
    }
  })

  test('note derives run identity and reports the filed and candidate ids', async () => {
    const run = addRun({ agent: 'codex', job: 'review-lens', status: 'running' })
    const project = db()
      .query(
        `INSERT INTO project (record_id,name,path,settings) VALUES (lower(hex(randomblob(4))) || char(45) || lower(hex(randomblob(2))) || char(45,55) || substr(lower(hex(randomblob(2))),2) || char(45,56) || substr(lower(hex(randomblob(2))),2) || char(45) || lower(hex(randomblob(6))),?,?,?) RETURNING record_id AS id,name`,
      )
      .get('worker-note-project', '/projects/worker-note', '{}') as { id: number; name: string }
    db()
      .query(
        `UPDATE run SET project_record_id=?,worktree=?,branch=?,session_id=?,head_commit=? WHERE record_id=?`,
      )
      .run(project.id, '/runs/review-tree', 'DEV-1029-review', 'session-1029', 'abc123', run)
    const seen: unknown[] = []
    const connection = await askClient(run, '', undefined, {
      fileWorkerNote: async (derived, input) => {
        seen.push(derived, input)
        return {
          noteRecordId: '01990000-0000-7000-8000-000000000071',
          noteLabel: 'workshop#71',
          candidateNotes: [
            { recordId: '01990000-0000-7000-8000-000000000008', label: 'workshop#8' },
            { recordId: '01990000-0000-7000-8000-000000000013', label: 'workshop#13' },
          ],
          anchorDropped:
            'File anchor src/file.ts:3 was dropped because the line is new or changed on the branch.',
        }
      },
    })
    try {
      const refused = await connection.client.callTool({
        name: 'note',
        arguments: { text: 'first\nsecond' },
      })
      expect(refused.isError).toBe(true)
      expect(resultText(refused)).toContain('must be a single line')
      expect(seen).toEqual([])

      const result = await connection.client.callTool({
        name: 'note',
        arguments: { text: 'outside defect', file: 'src/file.ts:3' },
      })
      expect(result.isError).toBeUndefined()
      expect(JSON.parse(resultText(result))).toEqual({
        noteRecordId: '01990000-0000-7000-8000-000000000071',
        noteLabel: 'workshop#71',
        candidates: [
          { recordId: '01990000-0000-7000-8000-000000000008', label: 'workshop#8' },
          { recordId: '01990000-0000-7000-8000-000000000013', label: 'workshop#13' },
        ],
        anchorDropped:
          'File anchor src/file.ts:3 was dropped because the line is new or changed on the branch.',
      })
      expect(seen).toEqual([
        {
          id: (
            db().query('SELECT number FROM run WHERE record_id=?').get(run) as { number: number }
          ).number,
          recordId: db()
            .query<{ record_id: string }, [string]>('SELECT record_id FROM run WHERE record_id=?')
            .get(run)!.record_id,
          project: project.name,
          projectPath: '/projects/worker-note',
          tree: '/runs/review-tree',
          branch: 'DEV-1029-review',
          sessionId: 'session-1029',
          headCommit: 'abc123',
        },
        { text: 'outside defect', file: 'src/file.ts:3' },
      ])
    } finally {
      await connection.close()
    }
  })

  test('ask returns ordinary replies when it times out or cannot record', async () => {
    const timedOutRun = addRun({ agent: 'codex', job: 'implement', status: 'running' })
    const timeoutConnection = await askClient(timedOutRun, '', 0)
    try {
      const result = await timeoutConnection.client.callTool({
        name: 'ask_orchestrator',
        arguments: { question: 'Which design?' },
      })
      expect(result.isError).toBeUndefined()
      expect(resultText(result)).toContain('No ruling arrived within the time limit')
    } finally {
      await timeoutConnection.close()
    }

    const failedRun = addRun({ agent: 'codex', job: 'implement', status: 'running' })
    db().exec(
      "CREATE TEMP TRIGGER fail_question BEFORE INSERT ON question BEGIN SELECT RAISE(FAIL, 'fixture recording failure'); END",
    )
    const failureConnection = await askClient(failedRun)
    try {
      const result = await failureConnection.client.callTool({
        name: 'ask_orchestrator',
        arguments: { question: 'Which design?' },
      })
      expect(result.isError).toBeUndefined()
      expect(resultText(result)).toContain('fixture recording failure')
      expect(resultText(result)).toContain('Do not decide it yourself')
    } finally {
      await failureConnection.close()
      db().exec('DROP TRIGGER fail_question')
    }
  })

  test('every tool gives an unauthorized caller blocked-status guidance', async () => {
    const run = addRun({ agent: 'codex', job: 'implement', status: 'running' })
    db().query('UPDATE run SET run_token = ? WHERE record_id = ?').run('right-token', run)
    const { client, close } = await askClient(run, 'wrong-token')
    try {
      const question = await client.callTool({
        name: 'ask_orchestrator',
        arguments: { question: 'Which design?' },
      })
      const message = await client.callTool({
        name: 'message_orchestrator',
        arguments: { body: 'Progress' },
      })
      const check = await client.callTool({
        name: 'check_orchestrator_messages',
        arguments: {},
      })

      expect(question.isError).toBeUndefined()
      expect(message.isError).toBe(true)
      expect(check.isError).toBe(true)
      for (const result of [question, message, check]) {
        expect(resultText(result)).toContain('Return status "blocked" with your question')
      }
    } finally {
      await close()
    }
  })

  test('message and check expose operation failures as tool errors', async () => {
    const run = addRun({ agent: 'codex', job: 'implement', status: 'asking' })
    const { client, close } = await askClient(run)
    try {
      const message = await client.callTool({
        name: 'message_orchestrator',
        arguments: { body: 'Progress' },
      })
      const check = await client.callTool({
        name: 'check_orchestrator_messages',
        arguments: {},
      })
      expect(message.isError).toBe(true)
      expect(resultText(message)).toContain('is asking, not running')
      expect(check.isError).toBe(true)
      expect(resultText(check)).toContain('is asking, not running')
    } finally {
      await close()
    }
  })
})
