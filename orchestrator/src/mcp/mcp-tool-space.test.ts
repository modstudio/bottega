import { expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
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
  const api = createMemoryRecordApiClient()
  installRecordApiClient({
    ...api,
    whoami: async () => ({
      user: { id: 'user' },
      activeSpaceId: home,
      personalSpaceId: home,
      memberships: [
        { space_id: home, slug: 'home', permission: 'write' },
        { space_id: other, slug: 'other', permission: 'write' },
      ],
    }),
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
