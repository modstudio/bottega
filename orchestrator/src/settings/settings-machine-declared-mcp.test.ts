import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseToml } from '@decimalturn/toml-patch'
import { PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { McpServerDeclaration } from '../../../shared/mcp-server-resolver.ts'
import {
  declaredMcpPlacement,
  MCP_HEADERS_HELPER,
  renderDeclaredMcpServers,
} from './settings-machine-declared-mcp.ts'

function server(name: string, sessions: 'project' | 'all'): McpServerDeclaration {
  return { name, kind: 'http', url: `${name}/mcp/url`, headers: {}, sessions }
}

test(`places project servers only in their checkout and every server in ${PLATFORM_NAME}`, () => {
  const platformPath = `/projects/${PLATFORM_SLUG}`
  const placement = declaredMcpPlacement([
    { name: PLATFORM_SLUG, path: platformPath, declarations: [] },
    { name: 'one', path: '/projects/one', declarations: [server('one', 'project')] },
    { name: 'two', path: '/projects/two', declarations: [server('two', 'project')] },
  ])
  expect(placement.local).toEqual([
    { path: platformPath, servers: [server('one', 'project'), server('two', 'project')] },
    { path: '/projects/one', servers: [server('one', 'project')] },
    { path: '/projects/two', servers: [server('two', 'project')] },
  ])
  expect(placement.codex.map(({ name }) => name)).toEqual(['one', 'two'])
})

test('places all-session servers at user scope and owns every managed shadow name', () => {
  const placement = declaredMcpPlacement([
    {
      name: 'one',
      path: '/projects/one',
      declarations: [server('shared', 'all'), server('one', 'project')],
    },
  ])
  expect(placement.user).toEqual([server('shared', 'all')])
  expect(placement.local).toEqual([{ path: '/projects/one', servers: [server('one', 'project')] }])
  expect(placement.managedNames).toEqual(['shared', 'one'])
})

test('renders helpers and removes managed shadows from user, local, and project scopes', () => {
  const root = mkdtempSync(join(tmpdir(), 'declared-mcp-render-'))
  const platform = join(root, PLATFORM_SLUG)
  const one = join(root, 'one')
  const codex = join(root, '.codex')
  mkdirSync(platform)
  mkdirSync(one)
  mkdirSync(codex)
  const projects = [
    { name: PLATFORM_SLUG, path: platform, declarations: [] },
    { name: 'one', path: one, declarations: [server('one', 'project')] },
  ]
  writeFileSync(
    join(root, '.claude.json'),
    JSON.stringify({
      mcpServers: { one: { command: 'shadow-user' }, keep: { command: 'keep' } },
      projects: {
        [one]: { mcpServers: { one: { command: 'shadow-local' } } },
        [platform]: { mcpServers: {} },
      },
    }),
  )
  writeFileSync(
    join(one, '.mcp.json'),
    JSON.stringify({
      mcpServers: { one: { command: 'shadow-project' }, keep: { command: 'keep' } },
    }),
  )
  writeFileSync(
    join(codex, 'config.toml'),
    '[mcp_servers.one]\ncommand = "shadow"\n[mcp_servers.keep]\ncommand = "keep"\n',
  )
  try {
    const before = [
      readFileSync(join(root, '.claude.json'), 'utf8'),
      readFileSync(join(one, '.mcp.json'), 'utf8'),
      readFileSync(join(codex, 'config.toml'), 'utf8'),
    ]
    const checked = renderDeclaredMcpServers({
      environment: { HOME: root, CODEX_HOME: codex },
      projects,
      resolved: new Map([['one', { name: 'one', url: 'https://one.example.test/mcp' }]]),
      check: true,
    })
    expect(checked.every(({ changed }) => changed)).toBe(true)
    expect([
      readFileSync(join(root, '.claude.json'), 'utf8'),
      readFileSync(join(one, '.mcp.json'), 'utf8'),
      readFileSync(join(codex, 'config.toml'), 'utf8'),
    ]).toEqual(before)

    const results = renderDeclaredMcpServers({
      environment: { HOME: root, CODEX_HOME: codex },
      projects,
      resolved: new Map([['one', { name: 'one', url: 'https://one.example.test/mcp' }]]),
      check: false,
    })
    expect(results.every(({ changed }) => changed)).toBe(true)
    const claude = JSON.parse(readFileSync(join(root, '.claude.json'), 'utf8'))
    expect(claude.mcpServers).toEqual({ keep: { command: 'keep' } })
    expect(claude.projects[one].mcpServers.one).toEqual({
      type: 'http',
      url: 'https://one.example.test/mcp',
      headersHelper: MCP_HEADERS_HELPER,
    })
    expect(claude.projects[platform].mcpServers.one.headersHelper).toBe(MCP_HEADERS_HELPER)
    expect(JSON.parse(readFileSync(join(one, '.mcp.json'), 'utf8')).mcpServers).toEqual({
      keep: { command: 'keep' },
    })
    const codexConfig = parseToml(readFileSync(join(codex, 'config.toml'), 'utf8')) as {
      mcp_servers: Record<string, Record<string, string>>
    }
    expect(codexConfig.mcp_servers.one).toEqual({
      url: 'https://one.example.test/mcp',
      http_headers_helper: MCP_HEADERS_HELPER,
    })
    expect(codexConfig.mcp_servers.keep).toEqual({ command: 'keep' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
