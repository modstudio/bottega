import { expect, test } from 'bun:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { setDoc } from '../../test/fixtures/docs.ts'
import { collectCanonLintInput } from '../canon/canon-files.ts'
import { createDocsMcpServer } from '../mcp/mcp.ts'
import { upsertProject } from '../project/projects.ts'
import { resumeBriefHandoff } from '../session/resume-brief-handoff.ts'
import { readDocHistory } from './doc-authoritative-read.ts'
import { docCommand } from './doc-commands.ts'
import { selectDocWriteTree } from './doc-write-tree.ts'
import { signedInDocOwner, setDoc as writeDoc } from './docs.ts'

async function command(args: string[]) {
  const values = new Map<string, string>()
  const present = new Set<string>()
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]
    if (!argument?.startsWith('--')) continue
    const name = argument.slice(2)
    present.add(name)
    const next = args[index + 1]
    if (next !== undefined && !next.startsWith('--')) values.set(name, args[++index]!)
  }
  const out: string[] = []
  const err: string[] = []
  let code = 0
  try {
    await docCommand(
      args[1] ?? 'list',
      args,
      {
        has: (name) => present.has(name),
        flag: (name) => values.get(name),
      },
      {
        log: (...parts) => out.push(parts.join(' ')),
        usage: (): never => {
          throw new Error('unexpected usage')
        },
        error: (...parts) => err.push(parts.join(' ')),
        write: (value) => out.push(value),
        writeStdout: async (value) => {
          out.push(value)
        },
        stdinText: async () => '',
        stdinIsTTY: false,
        cwd: () => process.cwd(),
        exitCode: (value) => {
          code = value
        },
      },
      {
        selectDocWriteTree,
        collectCanonLintInput,
        consumeResumeHandoff: resumeBriefHandoff,
        revisionHistory: ({ scope, subject, slug, owner }) =>
          readDocHistory(scope, subject, slug, owner),
      },
    )
  } catch (error) {
    code = 1
    err.push(error instanceof Error ? error.message : String(error))
  }
  return { code, out: out.join('\n'), err: err.join('\n') }
}

test(`${PLATFORM_SLUG} doc set reports title and audience together for an article create`, async () => {
  const result = await command([
    'doc',
    'set',
    'missing-article-fields',
    '--scope',
    'global',
    '--kind',
    'article',
    '--reason',
    'create article',
  ])
  expect(result.code).toBe(1)
  expect(result.err).toContain('missing required arguments: --title, --audience')
  expect(result.err).toContain('--title T [--audience A] --reason TEXT')
})

test(`${PLATFORM_SLUG} doc warnings --user uses the resolved owner address`, async () => {
  const owner = await signedInDocOwner()
  await writeDoc({
    scope: 'settings',
    subject: null,
    owner,
    slug: 'settings',
    title: 'User warning',
    body: '{"permissions":{"allow":[]},"hooks":{},"envKeys":[]}\n',
    reason: 'seed owned warning fixture',
    kind: 'article',
    audiences: ['technical'],
  })

  const result = await command(['doc', 'warnings', '--user', '--scope', 'settings'])
  expect(result.code).toBe(0)
  expect(result.out).toContain('settings/_/settings:1 article has no written summary')
})

test('CLI and MCP consume resolve an omitted subject from the only stored match', async () => {
  const project = 'consume-subject-project'
  const body = `---\nstatus: open\nepic: DEV-2897\nproject: ${project}\nwritten: 2026-12-15T00:00:00.000Z\n---\n\nNEXT ACTION: continue\n`
  upsertProject({
    recordId: newRecordId(),
    name: project,
    path: '/w/consume-subject-project',
    settings: {},
  })
  for (const slug of ['cli-subjectless', 'mcp-subjectless']) {
    await setDoc({ scope: 'resume', subject: project, slug, title: slug, body })
  }

  const cli = await command(['doc', 'consume', 'cli-subjectless', '--scope', 'resume'])
  expect(cli.code).toBe(0)
  expect(cli.out).toContain(`consumed resume/${project}/cli-subjectless`)

  const server = createDocsMcpServer()
  const client = new Client({ name: 'doc-consume-test', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  try {
    const result = await client.callTool({
      name: 'consume_doc',
      arguments: { scope: 'resume', slug: 'mcp-subjectless' },
    })
    const content = 'content' in result && Array.isArray(result.content) ? result.content[0] : null
    expect(content).toMatchObject({ type: 'text' })
    expect(JSON.parse(content && 'text' in content ? content.text : '{}')).toMatchObject({
      subject: project,
      slug: 'mcp-subjectless',
    })
  } finally {
    await client.close()
    await server.close()
  }
})
