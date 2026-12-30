import { expect, spyOn, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import * as bounded from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { requestedSpace } from '../../../shared/command-space.ts'
import { gitToplevel } from '../../../shared/git.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { setDoc as seedDoc } from '../../test/fixtures/docs.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { db, sessionId } from '../database/db.ts'
import { upsertProject } from '../project/projects.ts'
import { rememberProjectSpace } from '../project-space-cache.ts'
import { applyPortCatalogueRow } from '../record/record-cache-port.ts'
import { composeWorkflowWithCursor } from '../workflow/workflow-cursor.ts'
import { publishCursorWorkflowFixture } from '../workflow/workflow-store.fixture.ts'
import { createDocsMcpServer } from './mcp.ts'
import { registerDocTools } from './mcp-doc-tools.ts'
import { registerSubjectTools } from './mcp-subject-tools.ts'
import { installMcpToolSpace } from './mcp-tool-space.ts'

async function withToolServer(
  register: (server: McpServer) => void,
  run: (client: Client) => Promise<void>,
) {
  const server = new McpServer({ name: 'tool-space-test', version: '1' })
  installMcpToolSpace(server)
  register(server)
  await withServedOfSpace(server, run)
}

async function withServedOfSpace(server: McpServer, run: (client: Client) => Promise<void>) {
  const client = new Client({ name: 'tool-space-test', version: '1' })
  const [caller, receiver] = InMemoryTransport.createLinkedPair()
  await server.connect(receiver)
  await client.connect(caller)
  try {
    await run(client)
  } finally {
    await client.close()
    await server.close()
  }
}

test('registration refuses undeclared tools and schemas that define space', () => {
  const server = new McpServer({ name: 'tool-space-test', version: '1' })
  installMcpToolSpace(server)
  const invoke = () => ({ content: [] })
  expect(() => server.registerTool('unknown_tool', {}, invoke)).toThrow('has no space declaration')
  expect(() =>
    server.registerTool('list_projects', { inputSchema: { space: z.string() } }, invoke),
  ).toThrow('declares its own space input')
})

test('registration trims and isolates named spaces and keeps them out of handler inputs', async () => {
  const arrivals: (() => void)[] = []
  await withToolServer(
    (server) =>
      server.registerTool('list_docs', { inputSchema: z.object({}) }, async (args) => {
        const reached = new Promise<void>((resolve) => {
          arrivals.push(resolve)
          if (arrivals.length === 2) for (const release of arrivals) release()
        })
        await reached
        return { content: [{ type: 'text', text: JSON.stringify([requestedSpace(), args]) }] }
      }),
    async (client) => {
      const results = await Promise.all(
        [' home ', ' other '].map((space) =>
          client.callTool({ name: 'list_docs', arguments: { space } }),
        ),
      )
      expect(results.map(({ content }) => content)).toEqual([
        [{ type: 'text', text: '["home",{}]' }],
        [{ type: 'text', text: '["other",{}]' }],
      ])
    },
  )
})

test('none forbids space without advertising it and keeps strict validation', async () => {
  let called = 0
  await withToolServer(
    (server) =>
      server.registerTool(
        'search_code',
        { inputSchema: z.strictObject({ query: z.string() }) },
        () => {
          called++
          return { content: [] }
        },
      ),
    async (client) => {
      const { inputSchema } = (await client.listTools()).tools[0]!
      expect(inputSchema).toMatchObject({ properties: { query: { type: 'string' } } })
      expect(inputSchema).not.toHaveProperty('properties.space')
      const refusal = await client.callTool({
        name: 'search_code',
        arguments: { query: 'test', space: 'home' },
      })
      expect(refusal.isError).toBe(true)
      expect(refusal.content).toEqual([
        { type: 'text', text: 'search_code uses no space; retry without space' },
      ])
      expect(
        (await client.callTool({ name: 'search_code', arguments: { query: 'test', extra: true } }))
          .isError,
      ).toBe(true)
      expect(called).toBe(0)
      expect(
        (await client.callTool({ name: 'search_code', arguments: { query: 'test' } })).isError,
      ).not.toBe(true)
      expect(called).toBe(1)
    },
  )
})

test('document and subject calls enforce the named space before using the address', async () => {
  const home = newRecordId()
  const other = newRecordId()
  const project = 'mcp-doc-space-fixture'
  upsertProject({
    recordId: newRecordId(),
    name: project,
    path: '/fixture/mcp-doc-space',
    settings: { space: 'home', keyPrefixes: ['DOCSC'] },
  })
  const stored = await seedDoc({
    scope: 'project',
    subject: project,
    slug: 'fixture',
    title: 'Fixture',
    body: 'Fixture',
  })
  const id = stored.record_id
  const revision = stored.revision!
  db().query('UPDATE doc SET space_id=? WHERE record_id=?').run(home, id)
  const row = {
    id,
    spaceId: home,
    scope: 'project',
    subject: project,
    owner: null,
    slug: 'fixture',
    title: 'Fixture',
    body: 'Fixture',
    delivery: 'demand',
    audiences: ['technical'],
    latestRevisionId: revision,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  }
  const reads: (string | undefined)[] = []
  let memberReads = 0
  const api = createMemoryRecordApiClient()
  installRecordApiClient({
    ...api,
    whoami: async () => {
      memberReads++
      return {
        user: { id: 'user' },
        activeSpaceId: home,
        personalSpaceId: home,
        memberships: [
          { space_id: home, slug: 'home', permission: 'write' },
          { space_id: other, slug: 'other', permission: 'write' },
        ],
      }
    },
    listDocs: async (_query, destination) => {
      reads.push(destination?.destinationSpaceId)
      return { items: destination?.destinationSpaceId === home ? [row] : [], nextCursor: null }
    },
  })
  try {
    await withToolServer(
      (server) => {
        registerDocTools(server, {
          selectDocWriteTree: () => undefined,
          collectCanonLintInput: undefined as never,
        })
        registerSubjectTools(server)
      },
      async (client) => {
        for (const [name, args] of [
          ['list_docs', { scope: 'project', subject: project }],
          ['list_docs', { scopes: ['project', 'stack'], subject: project }],
          ['list_subjects', { project }],
          ['add_subject', { project, name: 'item', definition: 'Fixture' }],
          ['rename_subject', { project, subject: 'item', name: 'renamed' }],
          ['define_subject', { project, subject: 'item', definition: 'Fixture' }],
          ['reorder_subjects', { project, subjects: ['item'] }],
          ['retire_subject', { project, subject: 'item' }],
          ['get_context', { task: 'DOCSC-1' }],
          ['clear_context', { task: 'DOCSC-1' }],
          ['drop_context_item', { task: 'DOCSC-1', id: 'item' }],
          [
            'set_context_item',
            { task: 'DOCSC-1', id: 'item', kind: 'fact', source: 'test', body: 'Fixture' },
          ],
        ] as const) {
          const response = await client.callTool({ name, arguments: { ...args, space: 'other' } })
          expect(response.isError, name).toBe(true)
          expect(JSON.stringify(response.content), name).toContain('retry with --space home')
        }
        expect(reads).toEqual([])
        const address = { scope: 'project', subject: project, slug: 'fixture' }
        const write = { ...address, reason: 'Check destination' }
        await expectSpaceRefusals(client, [
          ['get_doc', address],
          ['list_doc_revisions', address],
          ['get_doc_revision', { id: revision }],
          ['set_doc', { ...write, body: 'changed', title: 'Changed' }],
          ['set_doc_status', { ...write, status: 'archived' }],
          ['remove_doc', write],
          ['consume_doc', address],
        ])
        expect(db().query('SELECT body FROM doc WHERE record_id=?').get(id)).toEqual({
          body: 'Fixture',
        })
        reads.length = 0
        const filtered = await client.callTool({
          name: 'list_docs',
          arguments: { scopes: ['stack', 'agent'], subject: project, space: 'other' },
        })
        expect(filtered.isError).not.toBe(true)
        expect(filtered.content).toEqual([{ type: 'text', text: '[]' }])
        expect(reads).toEqual([other])
        db().query('UPDATE doc SET space_id=NULL WHERE record_id=?').run(id)
        const unknown = await client.callTool({
          name: 'get_doc_revision',
          arguments: { id: revision, space: 'other' },
        })
        expect(unknown.isError).toBe(true)
        expect(JSON.stringify(unknown.content)).toContain(
          'could not establish the document revision space',
        )
        const membersBefore = memberReads
        const plain = await client.callTool({
          name: 'get_doc_revision',
          arguments: { id: revision },
        })
        expect(plain.isError).not.toBe(true)
        expect(JSON.stringify(plain.content)).toContain(revision)
        for (const [name, args] of [
          ['list_subjects', { project }],
          ['get_context', { session: newRecordId() }],
        ] as const) {
          const result = await client.callTool({ name, arguments: args })
          expect(result.isError, JSON.stringify(result.content)).not.toBe(true)
        }
        expect(memberReads).toBe(membersBefore)
      },
    )
  } finally {
    installRecordApiClient(createMemoryRecordApiClient())
  }
})

type ToolCase = readonly [string, Readonly<Record<string, unknown>>]
async function expectSpaceRefusals(client: Client, cases: readonly ToolCase[], home = 'home') {
  for (const [name, args] of cases) {
    const response = await client.callTool({ name, arguments: { ...args, space: 'other' } })
    expect(response.isError, name).toBe(true)
    expect(JSON.stringify(response.content), name).toContain(`retry with --space ${home}`)
  }
}

function installSpaceIdentity(home: string, other: string) {
  const api = createMemoryRecordApiClient()
  let memberships = 0
  installRecordApiClient({
    ...api,
    whoami: async () => {
      memberships++
      return {
        user: { id: 'fixture-user' },
        activeSpaceId: home,
        personalSpaceId: home,
        memberships: [
          { space_id: home, slug: 'home', permission: 'write' },
          { space_id: other, slug: 'other', permission: 'write' },
        ],
      }
    },
  })
  return () => memberships
}

test('workflow, review, lens, port, and project tools check their owners on the served endpoint', async () => {
  const home = newRecordId()
  const other = newRecordId()
  const project = PLATFORM_SLUG
  const source = 'space-mcp-other'
  const projectId = newRecordId()
  const sourceId = newRecordId()
  const review = newRecordId()
  const now = new Date().toISOString()
  const workflow = 'space-mcp-flow'
  upsertProject({
    recordId: projectId,
    name: project,
    path: gitToplevel(process.cwd())!,
    stack: 'bun',
    settings: {
      space: 'home',
      gate: 'bun run check',
      trunk: 'main',
      docs: { protocol: 'orch-docs' },
    },
  })
  upsertProject({
    recordId: sourceId,
    name: source,
    path: '/fixtures/space-mcp-other',
    settings: { space: 'other' },
  })
  publishCursorWorkflowFixture(workflow, [
    { slug: 'default', title: 'Default', default: true, steps: ['verify'] },
  ])
  const opened = await composeWorkflowWithCursor(
    workflow,
    project,
    'default',
    { key: 'DEV-1' },
    { session: sessionId() },
    undefined,
    {},
    {},
  )
  const cursor = opened.cursor!.id
  db()
    .query(
      'INSERT INTO review(record_id, number, recorded_at, project_record_id) VALUES(?, 71, ?, ?)',
    )
    .run(review, now, projectId)
  for (const [targetProjectId, spaceId] of [
    [projectId, home],
    [sourceId, other],
  ] as const)
    applyPortCatalogueRow(db(), 'port_ref', {
      id: newRecordId(),
      spaceId,
      targetProjectId,
      taskKey: 'DEV-1',
      note: spaceId,
      createdAt: now,
      updatedAt: now,
      resolvedAt: null,
      deletedAt: null,
      version: 1,
    })
  rememberProjectSpace(db(), project, home)
  rememberProjectSpace(db(), source, other)
  const reads = installSpaceIdentity(home, other)
  try {
    await withServedOfSpace(
      createDocsMcpServer({ registerSchemaReload: () => {} }),
      async (client) => {
        const address = { project, slug: workflow }
        const pair = { source, target: project }
        const ref = { project, task_key: 'DEV-1' }
        await expectSpaceRefusals(client, [
          ['compose_workflow', address],
          ['get_workflow_step', { ...address, step: 'verify' }],
          ['get_workflow_step', { ...address, step: 'verify', cursor }],
          ['next_workflow_step', { ...address, note: 'Completed the fixture.' }],
          ['next_workflow_step', { ...address, note: 'Completed the fixture.', cursor }],
          ['queue_workflow_child', { project, child: 'DEV-2', session: 'fixture' }],
          ['start_workflow_child', { project, cursor }],
          ['attach_workflow_text', { cursor, text: 'Fixture working text.' }],
          [
            'await_workflow_ruling',
            { ...address, question: 'Which route should the fixture take?', cursor },
          ],
          ['rule_workflow', { ...address, ruling: 'Use the configured route.', cursor }],
          ['handoff_workflow', { project, workflow, cursor, reason: 'Fixture handoff.' }],
          ['repin_workflow', { cursor, reason: 'Fixture repin.' }],
          ['abandon_workflow', { project, cursor, reason: 'Fixture abandon.' }],
          ['get_lens', { project, id: 'correctness' }],
          ['list_reviews', { project }],
          ['get_review', { id: review }],
          ['inspect_port_baseline', pair],
          ['set_port_baseline', { ...pair, source_commit: null }],
          ['list_port_skips', pair],
          ['record_port_skip', { ...pair, candidate: 'fixture', reason: 'Fixture skip.' }],
          ['get_port_ledger_ref', ref],
          [
            'set_port_ledger_ref',
            {
              ...ref,
              note: 'Fixture reference.',
              sources: [{ project: source, commits: [], paths: [], note: 'Fixture source.' }],
            },
          ],
          ['resolve_port_ledger_ref', ref],
          ['delete_erroneous_port_ledger_ref', ref],
          ['project_brief', { name: project }],
          ['note', { project, text: 'File a fixture note.' }],
          [
            'file_issue',
            {
              reporting_project: project,
              kind: 'suggestion',
              what_happened: 'Observed fixture.',
              expected: 'Expected fixture.',
              evidence: 'Fixture output.',
              not_established: 'Fixture limits.',
            },
          ],
        ])
        for (const [name, expected, excluded] of [
          ['list_projects', source, project],
          ['list_port_ledger_refs', other, home],
        ] as const) {
          const result = await client.callTool({ name, arguments: { space: 'other' } })
          expect(result.isError, name).not.toBe(true)
          expect(JSON.stringify(result.content), name).toContain(expected)
          expect(JSON.stringify(result.content), name).not.toContain(excluded)
        }
        expect(
          (await client.callTool({ name: 'list_reviews', arguments: { space: 'other' } })).content,
        ).toEqual([{ type: 'text', text: '[]' }])
        const before = reads()
        const listed = await client.callTool({ name: 'list_projects' })
        expect(JSON.stringify(listed.content)).toContain(project)
        for (const name of ['list_reviews', 'list_port_ledger_refs', 'list_workflows']) {
          const result = await client.callTool({ name })
          expect(result.isError, JSON.stringify(result.content)).not.toBe(true)
        }
        expect(reads()).toBe(before)
        for (const name of ['search_code', 'setup_plan', 'setup_apply']) {
          const response = await client.callTool({ name, arguments: { space: 'other' } })
          expect(response.content, name).toEqual([
            { type: 'text', text: `${name} uses no space; retry without space` },
          ])
        }
      },
    )
  } finally {
    installRecordApiClient(createMemoryRecordApiClient())
  }
})

const spaceCases = {
  refuse: [
    'get_doc',
    'get_doc_revision',
    'list_docs',
    'list_doc_revisions',
    'set_doc',
    'set_doc_status',
    'remove_doc',
    'consume_doc',
    'list_subjects',
    'add_subject',
    'rename_subject',
    'define_subject',
    'reorder_subjects',
    'retire_subject',
    'get_context',
    'set_context_item',
    'drop_context_item',
    'clear_context',
    'queue_workflow_child',
    'start_workflow_child',
    'compose_workflow',
    'get_workflow_step',
    'attach_workflow_text',
    'next_workflow_step',
    'await_workflow_ruling',
    'rule_workflow',
    'handoff_workflow',
    'repin_workflow',
    'abandon_workflow',
    'get_lens',
    'list_reviews',
    'get_review',
    'inspect_port_baseline',
    'set_port_baseline',
    'list_port_skips',
    'record_port_skip',
    'get_port_ledger_ref',
    'set_port_ledger_ref',
    'resolve_port_ledger_ref',
    'delete_erroneous_port_ledger_ref',
    'board_post',
    'board_ask',
    'board_reply',
    'board_thread',
    'board_accept',
    'board_file_note',
    'board_ack',
    'board_status',
    'board_withdraw',
    'board_suggestion_post',
    'board_suggestion_decline',
    'board_claim_take',
    'board_claim_renew',
    'board_claim_release',
    'board_claim_list',
    'board_claim_release_task',
    'answer_questions',
    'file_ruling',
    'overturn_ruling',
    'relay_question',
    'note',
    'file_issue',
    'project_brief',
  ],
  filter: [
    'list_docs',
    'list_reviews',
    'list_port_ledger_refs',
    'board_read',
    'board_claim_list',
    'list_open_questions',
    'list_projects',
  ],
  destination: [
    'list_docs',
    'get_doc',
    'list_doc_revisions',
    'set_doc',
    'set_doc_status',
    'consume_doc',
    'remove_doc',
    'list_config',
    'get_config',
    'set_config',
    'list_workflows',
    'search_docs',
    'list_port_doctrine',
    'add_port_doctrine_rule',
    'retire_port_doctrine_rule',
  ],
  none: ['search_code', 'setup_plan', 'setup_apply'],
} as const

test('each tool advertised by the docs server has a space case', async () => {
  await withServedOfSpace(
    createDocsMcpServer({ registerSchemaReload: () => {} }),
    async (client) => {
      const { tools } = await client.listTools()
      const cases = new Set(Object.values(spaceCases).flat())
      expect(tools.map(({ name }) => name).toSorted()).toEqual([...cases].toSorted())
      const none = new Set<string>(spaceCases.none)
      for (const { name, inputSchema } of tools) {
        if (none.has(name)) expect(inputSchema.properties, name).not.toHaveProperty('space')
        else {
          expect(inputSchema.properties?.space, name).toMatchObject({
            type: 'string',
            minLength: 1,
            description: 'space slug or id',
          })
          expect(inputSchema.required ?? [], name).not.toContain('space')
        }
      }
    },
  )
})

test('note and issue child commands carry the named space through the write and attachment', async () => {
  const home = newRecordId()
  const other = newRecordId()
  upsertProject({
    recordId: newRecordId(),
    name: PLATFORM_SLUG,
    path: gitToplevel(process.cwd())!,
    settings: { space: 'other', worktree: { keyPattern: '^DEV-[1-9][0-9]*$' } },
  })
  installSpaceIdentity(home, other)
  const noteId = newRecordId()
  const run = spyOn(bounded, 'startBounded').mockImplementation(
    async (argv) =>
      ({
        stdout: argv.includes('note')
          ? JSON.stringify({
              record_id: noteId,
              number: 1,
              label: 'fixture#1',
              sightings: 1,
              candidates: [],
            })
          : 'DEV-1',
        stderr: '',
        exitCode: 0,
      }) as Awaited<ReturnType<typeof bounded.startBounded>>,
  )
  try {
    await withServedOfSpace(
      createDocsMcpServer({ registerSchemaReload: () => {} }),
      async (client) => {
        const note = await client.callTool({
          name: 'note',
          arguments: { text: 'File a fixture note.', space: 'other' },
        })
        expect(note.isError, JSON.stringify(note.content)).not.toBe(true)
        const issue = await client.callTool({
          name: 'file_issue',
          arguments: {
            kind: 'suggestion',
            what_happened: 'Observed fixture.',
            expected: 'Expected fixture.',
            evidence: 'Fixture output.',
            not_established: 'Fixture limits.',
            space: 'other',
          },
        })
        expect(issue.isError, JSON.stringify(issue.content)).not.toBe(true)
      },
    )
    const writes = run.mock.calls.map(([argv]) => {
      const verb = argv.includes('note') ? 'note' : argv.includes('doc') ? 'task doc' : 'task'
      const option = argv.indexOf('--space')
      return [verb, option >= 0 ? argv[option + 1] : undefined]
    })
    expect(writes).toEqual([
      ['note', 'other'],
      ['task', 'other'],
      ['task doc', 'other'],
    ])
  } finally {
    run.mockRestore()
    installRecordApiClient(createMemoryRecordApiClient())
  }
})
