import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from './brand.ts'
import type { McpServerDeclaration } from './mcp-server-resolver.ts'
import { resolveMcpServer } from './mcp-server-resolver.ts'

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
      url: 'https://fixture.test/mcp',
      headers: { Authorization: 'Bearer opaque-value' },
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
