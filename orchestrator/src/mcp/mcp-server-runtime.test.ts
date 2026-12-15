import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { ConfigClientError } from '../../../shared/config-client.ts'
import { ConfigValueMissingError } from '../../../shared/config-store-read.ts'
import type { McpServerDeclaration } from '../../../shared/mcp-server-resolver.ts'
import type { Project } from '../project/projects.ts'
import {
  resolveRuntimeMcpServer,
  resolveRuntimeMcpServerTarget,
  runtimeMcpConfigValue,
} from './mcp-server-runtime.ts'

test('MCP config reads map a missing value to undefined', async () => {
  await expect(
    runtimeMcpConfigValue('fixture/mcp/token', 'fixture', async () => {
      throw new ConfigValueMissingError('fixture/mcp/token')
    }),
  ).resolves.toBeUndefined()
})

test('MCP config reads propagate a not-configured client error', async () => {
  const error = await runtimeMcpConfigValue('fixture/mcp/token', 'fixture', async () => {
    throw new ConfigClientError('not-configured', '/v1/config')
  }).catch((cause: unknown) => cause)

  expect(error).toBeInstanceOf(ConfigClientError)
})

test('MCP resolution refuses a server name declared by two projects', async () => {
  const declaration: McpServerDeclaration = {
    name: 'shared',
    kind: 'http',
    url: 'fixture/mcp/url',
    headers: {},
    sessions: 'project',
  }
  const resolution = await resolveRuntimeMcpServer('shared', {
    declarations: () => [
      { declaration, project: 'alpha' },
      { declaration, project: 'beta' },
    ],
  })

  expect(resolution).toMatchObject({ kind: 'refused' })
  if (resolution.kind !== 'refused') throw new Error('expected a refusal')
  expect(resolution.message).toContain('alpha, beta')
  expect(resolution.message).toContain(`${PLATFORM_SLUG} project set`)
})

test('runtime resolution enforces the calling worker project grant', async () => {
  const declaration = (name: string): McpServerDeclaration => ({
    name,
    kind: 'http',
    url: `${name}/mcp/url`,
    headers: {},
    sessions: 'project',
  })
  const alpha = {
    name: 'alpha',
    path: '/projects/alpha',
    settings: { mcp: { servers: [declaration('alpha')] } },
  } as Project
  const beta = {
    name: 'beta',
    path: '/projects/beta',
    settings: { mcp: { servers: [declaration('beta')] } },
  } as Project
  const run = {
    id: 'run-a',
    number: 41,
    project: 'alpha',
    tree: '/trees/alpha',
    job: 'review-lens',
    branch: null,
    minted_branch: null,
  }

  await expect(
    resolveRuntimeMcpServerTarget('beta', {
      declarations: () => [
        { declaration: declaration('alpha'), project: 'alpha' },
        { declaration: declaration('beta'), project: 'beta' },
      ],
      workerAccess: {
        environment: { BOTTEGA_RUN_ID: run.id },
        run: () => run,
        project: (name) => (name === 'alpha' ? alpha : name === 'beta' ? beta : null),
        register: () => [alpha, beta],
      },
    }),
  ).rejects.toThrow('MCP server "beta" is not granted to worker run 41')
})

test('header resolution is refused outright inside a worker', async () => {
  await expect(
    resolveRuntimeMcpServer('fixture', {
      workerAccess: { environment: { BOTTEGA_RUN_ID: 'run-a' } },
      declarations: () => {
        throw new Error('must not read declarations')
      },
    }),
  ).rejects.toThrow(
    'MCP headers are unavailable in a worker; a worker reaches project servers only through its launch entries',
  )
})

test('a hosted-only HTTP server resolves its URL and headers from the same owner', async () => {
  const declaration: McpServerDeclaration = {
    name: 'hosted',
    kind: 'http',
    url: 'hosted/mcp/url',
    headers: { Authorization: { path: 'hosted/mcp/header' } },
    sessions: 'project',
  }
  const owner = {
    recordId: 'hosted-project-id',
    spaceId: 'hosted-space-id',
    name: 'hosted-project',
    policy: {},
    declarations: [declaration],
  }
  const reads: Array<{ path: string; recordId: string; spaceId: string | null }> = []

  const resolution = await resolveRuntimeMcpServerTarget('hosted', {
    owners: () => [],
    authority: () => ({ verdict: 'hosted' }),
    readHosted: async () => [owner],
    readOwner: async (path, selected) => {
      reads.push({ path, recordId: selected.recordId, spaceId: selected.spaceId })
      return path.endsWith('/url') ? 'https://hosted.example.test/mcp' : 'resolved-header'
    },
  })

  expect(resolution).toMatchObject({
    kind: 'resolved',
    project: 'hosted-project',
    owner: {
      recordId: 'hosted-project-id',
      spaceId: 'hosted-space-id',
      name: 'hosted-project',
    },
    launch: {
      kind: 'http',
      url: 'https://hosted.example.test/mcp',
      headers: { Authorization: 'resolved-header' },
    },
  })
  expect(reads).toEqual([
    { path: 'hosted/mcp/url', recordId: 'hosted-project-id', spaceId: 'hosted-space-id' },
    { path: 'hosted/mcp/header', recordId: 'hosted-project-id', spaceId: 'hosted-space-id' },
  ])
})
