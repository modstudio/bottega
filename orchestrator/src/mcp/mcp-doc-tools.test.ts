import { expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server'
import { newRecordId } from '../../../shared/record-id.ts'
import { getDoc } from '../../test/fixtures/doc-local-read.ts'
import { setDoc } from '../../test/fixtures/docs.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { installResolvedOverrideRequest } from '../../test/override-install.ts'
import { db } from '../database/db.ts'
import { DocRevisionConflictError } from '../doc/doc-revision-conflict.ts'
import { projectByName, upsertProject } from '../project/projects.ts'
import { grantHookOverride } from '../refusal-override/refusal-override-grant.ts'
import { installOverrideRequest } from '../refusal-override/refusal-override-pass.ts'
import { registerDocTools, rethrowMcpDocWriteError } from './mcp-doc-tools.ts'

const project = 'mcp-canon-write'
const slug = '.agents/rules/mcp-canon-write.md'
const initialBody = '---\ndescription: MCP canon write fixture\n---\n\n# Initial rule\n'
const selectedTree = '/fixture/canon-tree'
const canonFacts = {
  trackedPaths: [slug, 'orchestrator/src/mcp/supplied.ts'],
  packageScripts: [],
  sourceTexts: [],
}

function smallCanonTree(input?: { subject: string | null }) {
  const selected = projectByName(input?.subject ?? project)
  return selected ? { project: selected, root: selectedTree } : undefined
}

const collectCanonLintInput = () => canonFacts

test.each([
  [
    'stale-revision',
    'refusing stale document update',
    'refusing stale document update; pass expected_revision current; re-read with get_doc and re-apply the edit',
  ],
  [
    'already-exists',
    'refusing create because the row exists',
    'refusing create because the row exists; read it with get_doc, then pass expected_revision current to overwrite it',
  ],
] as const)('MCP renders the %s conflict from typed fields', (reason, condition, expected) => {
  expect(() =>
    rethrowMcpDocWriteError(
      new DocRevisionConflictError('CLI message and remedy', condition, reason, 'current'),
    ),
  ).toThrow(expected)
})

async function withDocClient(run: (client: Client) => Promise<void>): Promise<void> {
  const server = new McpServer({ name: 'orch-doc-test', version: '1.0.0' })
  registerDocTools(server, { selectDocWriteTree: smallCanonTree, collectCanonLintInput })
  const client = new Client({ name: 'orch-test', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  try {
    await run(client)
  } finally {
    await client.close()
    await server.close()
  }
}

async function canonFixture() {
  upsertProject({
    recordId: newRecordId(),
    name: project,
    path: selectedTree,
    canon: true,
    settings: {},
  })
  return setDoc({
    scope: 'canon',
    subject: project,
    slug,
    title: 'MCP canon write',
    body: initialBody,
    allowCanonBootstrap: true,
    canonTree: smallCanonTree(),
    collectCanonLintInput,
  })
}

test('set_doc stores the next revision against the selected canon tree', async () => {
  const current = await canonFixture()
  const body = `${initialBody}\nThe current rule cites \`orchestrator/src/mcp/supplied.ts\`.\n`

  await withDocClient(async (client) => {
    const result = await client.callTool({
      name: 'set_doc',
      arguments: {
        scope: 'canon',
        subject: project,
        slug,
        title: 'MCP canon write',
        body,
        reason: 'exercise the MCP canon set path',
        expected_revision: current.revision,
        cwd: process.cwd(),
      },
    })

    expect(result.isError).not.toBe(true)
    const written = JSON.parse((result.content as { text: string }[])[0]!.text) as {
      revision: string
    }
    expect(written).toMatchObject({
      body,
      tree: selectedTree,
    })
    expect(written.revision).not.toBe(current.revision)
    expect(getDoc('canon', project, slug)).toMatchObject({ body, revision: written.revision })
  })
})

test('set_doc returns standing document warnings', async () => {
  await withDocClient(async (client) => {
    const result = await client.callTool({
      name: 'set_doc',
      arguments: {
        scope: 'machine',
        slug: 'mcp-article-warning',
        title: 'MCP article warning',
        body: 'Catalog entry DEV-880 is current.',
        delivery: 'demand',
        kind: 'article',
        audiences: ['technical'],
        reason: 'exercise MCP article warning payload',
      },
    })

    expect(result.isError).not.toBe(true)
    const written = JSON.parse((result.content as { text: string }[])[0]!.text) as {
      lintFindings: unknown[]
    }
    expect(written.lintFindings).toEqual([
      expect.objectContaining({
        rule: 'doc/article-summary',
        level: 'warning',
        message: 'article has no written summary',
      }),
      expect.objectContaining({
        rule: 'doc/issue',
        level: 'warning',
        message: 'contains a task key',
      }),
    ])
  })
})

test('set_doc refuses an existing canon row without expected_revision', async () => {
  const current = await canonFixture()

  await withDocClient(async (client) => {
    const result = await client.callTool({
      name: 'set_doc',
      arguments: {
        scope: 'canon',
        subject: project,
        slug,
        title: 'MCP canon write',
        body: `${initialBody}\nChanged without a revision.\n`,
        reason: 'exercise the missing revision refusal',
        cwd: process.cwd(),
      },
    })

    expect(result.isError).toBe(true)
    expect((result.content as { text: string }[])[0]!.text).toContain(
      `current revision ${current.revision}; pass expected_revision ${current.revision}; ` +
        're-read with get_doc and re-apply the edit',
    )
  })
})

test('set_doc reports a stale canon revision with the MCP remedy', async () => {
  const current = await canonFixture()

  await withDocClient(async (client) => {
    const result = await client.callTool({
      name: 'set_doc',
      arguments: {
        scope: 'canon',
        subject: project,
        slug,
        title: 'MCP canon write',
        body: `${initialBody}\nChanged with a stale revision.\n`,
        reason: 'exercise the stale revision refusal',
        expected_revision: 'stale-revision',
        cwd: process.cwd(),
      },
    })

    expect(result.isError).toBe(true)
    expect((result.content as { text: string }[])[0]!.text).toContain(
      `current revision ${current.revision}; pass expected_revision ${current.revision}; ` +
        're-read with get_doc and re-apply the edit',
    )
  })
})

test('set_doc canon lint refusal names the MCP cwd remedy', async () => {
  const current = await canonFixture()

  await withDocClient(async (client) => {
    const result = await client.callTool({
      name: 'set_doc',
      arguments: {
        scope: 'canon',
        subject: project,
        slug,
        title: 'MCP canon write',
        body: `${initialBody}\nRead \`orchestrator/src/mcp/missing.ts\`.\n`,
        reason: 'exercise the MCP canon lint refusal',
        expected_revision: current.revision,
      },
    })

    expect(result.isError).toBe(true)
    const message = (result.content as { text: string }[])[0]!.text
    expect(message).toContain(
      `judged against ${selectedTree}; pass cwd <checkout> to validate against another checkout of ${project}`,
    )
    expect(message).not.toContain('--cwd')
  })
})

test('remove_doc removes at the expected revision against the selected canon tree', async () => {
  const current = await canonFixture()

  await withDocClient(async (client) => {
    const result = await client.callTool({
      name: 'remove_doc',
      arguments: {
        scope: 'canon',
        subject: project,
        slug,
        reason: 'exercise the MCP canon removal path',
        expected_revision: current.revision,
        cwd: process.cwd(),
      },
    })

    expect(result.isError).not.toBe(true)
    expect(JSON.parse((result.content as { text: string }[])[0]!.text)).toEqual({
      removed: true,
      tree: selectedTree,
    })
  })
})

test('remove_doc refuses an existing canon row without expected_revision', async () => {
  const current = await canonFixture()

  await withDocClient(async (client) => {
    const result = await client.callTool({
      name: 'remove_doc',
      arguments: {
        scope: 'canon',
        subject: project,
        slug,
        reason: 'exercise the missing revision refusal',
        cwd: process.cwd(),
      },
    })

    expect(result.isError).toBe(true)
    expect((result.content as { text: string }[])[0]!.text).toContain(
      `current revision ${current.revision}; pass expected_revision ${current.revision}; ` +
        're-read with get_doc and re-apply the edit',
    )
  })
})

test('remove_doc refuses a hosted miss after one authoritative read', async () => {
  const priorUrl = process.env.BOTTEGA_RECORD_API_URL
  let reads = 0
  const recordClient = createMemoryRecordApiClient()
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  installRecordApiClient({
    ...recordClient,
    listDocs: async () => {
      reads++
      return { items: [], nextCursor: null }
    },
  })
  try {
    await withDocClient(async (client) => {
      const result = await client.callTool({
        name: 'remove_doc',
        arguments: {
          scope: 'global',
          slug: 'missing-hosted',
          reason: 'exercise one-read MCP miss',
        },
      })
      expect(result.isError).toBe(true)
      expect((result.content as { text: string }[])[0]!.text).toContain(
        'no global/_ doc "missing-hosted" in every readable space',
      )
    })
    expect(reads).toBe(1)
  } finally {
    if (priorUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
    else process.env.BOTTEGA_RECORD_API_URL = priorUrl
    installRecordApiClient(createMemoryRecordApiClient())
  }
})

test('set_doc over the word limit passes after a granted pass and is refused once it is spent', async () => {
  upsertProject({
    recordId: newRecordId(),
    name: 'mcp-word-limit',
    path: process.cwd(),
    settings: {},
  })
  const body = Array.from({ length: 601 }, (_, index) => `word${index}`).join(' ')
  const writeArguments = {
    scope: 'project',
    subject: 'mcp-word-limit',
    slug: 'large-feature',
    title: 'Large feature',
    body,
    kind: 'article',
    delivery: 'demand',
    form: 'feature',
    audiences: ['technical'],
    summary: 'A deliberately large feature document.',
    reason: 'exercise the recorded pass at the MCP carrier',
  }
  const subject = { kind: 'doc', id: 'project/mcp-word-limit/large-feature' }

  await withDocClient(async (client) => {
    const refused = await client.callTool({ name: 'set_doc', arguments: writeArguments })
    expect(refused.isError).toBe(true)
    const refusedText = (refused.content as { text: string }[])[0]!.text
    expect(refusedText).toContain('doc.word-limit')
    expect(refusedText).toContain('override grant --code doc.word-limit --subject-kind doc')

    installResolvedOverrideRequest({
      code: 'doc.word-limit',
      reason: 'the fixture proves a recorded pass reaches an MCP caller',
      type: 'bypass',
      rulingId: null,
    })
    expect(
      grantHookOverride(
        { code: 'doc.word-limit', subjectKind: subject.kind, subjectId: subject.id },
        db(),
      ),
    ).toEqual({ granted: true })
    installOverrideRequest(null)

    const passed = await client.callTool({ name: 'set_doc', arguments: writeArguments })
    expect(passed.isError).not.toBe(true)
    const written = JSON.parse((passed.content as { text: string }[])[0]!.text) as {
      revision: string
    }
    expect(getDoc('project', 'mcp-word-limit', 'large-feature')).toMatchObject({ body })

    const again = await client.callTool({
      name: 'set_doc',
      arguments: { ...writeArguments, body: `${body} more`, expected_revision: written.revision },
    })
    expect(again.isError).toBe(true)
  })
})
