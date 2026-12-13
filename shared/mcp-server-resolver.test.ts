import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from './brand.ts'
import type { McpServerDeclaration } from './mcp-server-resolver.ts'
import {
  mcpServerDeclarationProblems,
  resolveMcpServer,
  resolveMcpServerWithConfigRead,
} from './mcp-server-resolver.ts'

const declarations: McpServerDeclaration[] = [
  {
    name: 'fixture',
    kind: 'http',
    url: 'fixture/mcp/url',
    headers: { Authorization: { path: 'fixture/mcp/token', scheme: 'Bearer' } },
    sessions: 'project',
  },
]

test('resolves an HTTP launch from declaration config reads', () => {
  expect(
    resolveMcpServer(declarations, 'fixture', {
      'fixture/mcp/url': 'https://fixture.test/mcp',
      'fixture/mcp/token': 'opaque-value',
    }),
  ).toEqual({
    kind: 'resolved',
    launch: {
      kind: 'http',
      url: 'https://fixture.test/mcp',
      headers: { Authorization: 'Bearer opaque-value' },
      secretPaths: ['fixture/mcp/token'],
      auth: { header: 'Authorization', path: 'fixture/mcp/token' },
    },
  })
})

test('refuses a missing URL with its config-set remedy', () => {
  const result = resolveMcpServer(declarations, 'fixture', {
    'fixture/mcp/token': 'opaque-value',
  })
  expect(result).toMatchObject({ kind: 'refused', path: 'fixture/mcp/url' })
  if (result.kind === 'refused')
    expect(result.message).toContain(`${PLATFORM_SLUG} config set fixture/mcp/url`)
})

test('refuses a missing header value without exposing other values', () => {
  const result = resolveMcpServer(declarations, 'fixture', {
    'fixture/mcp/url': 'https://fixture.test/mcp',
  })
  expect(result).toMatchObject({ kind: 'refused', path: 'fixture/mcp/token' })
  if (result.kind === 'refused')
    expect(result.message).toBe(
      `config fixture/mcp/token is missing; run ${PLATFORM_SLUG} config set fixture/mcp/token`,
    )
})

test('refuses an unknown server before reading config', () => {
  expect(resolveMcpServer(declarations, 'absent', {})).toEqual({
    kind: 'refused',
    message: 'unknown MCP server "absent"',
  })
})

test('records every declared HTTP secret path in declaration order', () => {
  const result = resolveMcpServer(
    [
      {
        name: 'fixture',
        kind: 'http',
        url: 'fixture/mcp/url',
        headers: {
          'X-Api-Key': { path: 'fixture/mcp/api-key' },
          Authorization: { path: 'fixture/mcp/authorization' },
        },
        sessions: 'project',
      },
    ],
    'fixture',
    {
      'fixture/mcp/url': 'https://fixture.test/mcp',
      'fixture/mcp/api-key': 'fixture-api-key-value',
      'fixture/mcp/authorization': 'fixture-authorization-value',
    },
  )
  expect(result).toMatchObject({
    kind: 'resolved',
    launch: {
      secretPaths: ['fixture/mcp/api-key', 'fixture/mcp/authorization'],
    },
  })
})

test('validates and resolves stdio environment config references', async () => {
  const stdio: McpServerDeclaration[] = [
    {
      name: 'tracker',
      kind: 'stdio',
      command: 'tracker-mcp',
      args: ['--stdio'],
      env: {
        TRACKER_URL: { path: 'fixture/tracker/url' },
        TRACKER_TOKEN: { path: 'fixture/tracker/token' },
      },
      headers: {},
      sessions: 'project',
    },
  ]
  const reads: string[] = []
  const resolution = await resolveMcpServerWithConfigRead(stdio, 'tracker', async (path) => {
    reads.push(path)
    return path.endsWith('/url') ? 'https://tracker.test' : 'fixture-token-value'
  })
  expect(reads).toEqual(['fixture/tracker/url', 'fixture/tracker/token'])
  expect(resolution).toEqual({
    kind: 'resolved',
    launch: {
      kind: 'stdio',
      command: 'tracker-mcp',
      args: ['--stdio'],
      env: {
        TRACKER_URL: 'https://tracker.test',
        TRACKER_TOKEN: 'fixture-token-value',
      },
    },
  })
})

test('refuses invalid stdio environment declarations and missing values', async () => {
  expect(
    mcpServerDeclarationProblems([
      {
        name: 'tracker',
        kind: 'stdio',
        command: 'tracker-mcp',
        args: [],
        env: {
          'BAD-NAME': { path: 'fixture/tracker/token' },
          EXTRA: { path: 'fixture/tracker/token', literal: 'not-allowed' },
        },
        headers: {},
        sessions: 'project',
      },
    ]),
  ).toEqual([
    'mcp.servers.0.env variable "BAD-NAME" is invalid',
    'mcp.servers.0.env.EXTRA has unknown keys: literal',
  ])

  const missing = await resolveMcpServerWithConfigRead(
    [
      {
        name: 'tracker',
        kind: 'stdio',
        command: 'tracker-mcp',
        args: [],
        env: { TRACKER_TOKEN: { path: 'fixture/tracker/token' } },
        headers: {},
        sessions: 'project',
      },
    ],
    'tracker',
    async () => undefined,
  )
  expect(missing).toEqual({
    kind: 'refused',
    path: 'fixture/tracker/token',
    message: `config fixture/tracker/token is missing; run ${PLATFORM_SLUG} config set fixture/tracker/token`,
  })
})
