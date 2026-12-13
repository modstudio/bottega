import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseToml } from '@decimalturn/toml-patch'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { McpServerDeclaration } from '../../../shared/mcp-server-resolver.ts'
import { declaredMcpPlacement } from './settings-machine-declared-mcp.ts'
import { renderCheckoutDeclaredMcp } from './settings-machine-declared-mcp-checkouts.ts'

const server: McpServerDeclaration = {
  name: 'fixture',
  kind: 'stdio',
  command: 'ignored',
  args: [],
  headers: {},
  sessions: 'project',
}

test('merges Grok and OpenCode entries and excludes their machine-local files', () => {
  const checkout = mkdtempSync(join(tmpdir(), 'declared-mcp-checkout-'))
  mkdirSync(join(checkout, '.grok'))
  writeFileSync(join(checkout, '.grok', 'config.toml'), '[mcp_servers.user]\ncommand = "keep"\n')
  writeFileSync(join(checkout, 'opencode.json'), '{"mcp":{"servers":{"user":{"type":"remote"}}}}')
  const excluded: string[] = []
  try {
    const results = renderCheckoutDeclaredMcp({
      placement: declaredMcpPlacement([
        { name: 'fixture', path: checkout, declarations: [server] },
      ]),
      harnesses: new Set(['grok', 'opencode']),
      check: false,
      tracked: () => false,
      exclude: (_checkout, paths) => {
        excluded.push(...paths)
        return '/info/exclude'
      },
    })
    expect(results.every(({ changed }) => changed)).toBe(true)
    const grok = parseToml(readFileSync(join(checkout, '.grok', 'config.toml'), 'utf8')) as {
      mcp_servers: Record<string, { command: string; args?: string[] }>
    }
    expect(grok.mcp_servers.user?.command).toBe('keep')
    expect(grok.mcp_servers.fixture).toEqual({
      command: PLATFORM_SLUG,
      args: ['mcp', 'connect', 'fixture'],
    })
    const opencode = JSON.parse(readFileSync(join(checkout, 'opencode.json'), 'utf8'))
    expect(opencode.mcp.servers.user).toEqual({ type: 'remote' })
    expect(opencode.mcp.servers.fixture.command).toEqual([
      PLATFORM_SLUG,
      'mcp',
      'connect',
      'fixture',
    ])
    expect(excluded).toEqual(['.grok/config.toml', 'opencode.json'])
  } finally {
    rmSync(checkout, { recursive: true, force: true })
  }
})

test('a tracked checkout config is reported and not edited', () => {
  const checkout = mkdtempSync(join(tmpdir(), 'declared-mcp-tracked-'))
  const path = join(checkout, 'opencode.json')
  writeFileSync(path, '{}')
  try {
    const results = renderCheckoutDeclaredMcp({
      placement: declaredMcpPlacement([
        { name: 'fixture', path: checkout, declarations: [server] },
      ]),
      harnesses: new Set(['opencode']),
      check: false,
      tracked: () => true,
    })
    expect(results).toEqual([
      expect.objectContaining({
        refused: true,
        detail: `refusing to edit tracked checkout file ${path}`,
      }),
    ])
    expect(readFileSync(path, 'utf8')).toBe('{}')
  } finally {
    rmSync(checkout, { recursive: true, force: true })
  }
})
