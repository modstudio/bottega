import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseToml } from '@decimalturn/toml-patch'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { McpServerDeclaration } from '../../../shared/mcp-server-resolver.ts'
import {
  declaredMcpHarnessStorePlan,
  declaredMcpPlacement,
} from './settings-machine-declared-mcp.ts'
import { renderCheckoutDeclaredMcp } from './settings-machine-declared-mcp-checkouts.ts'

const server: McpServerDeclaration = {
  name: 'fixture',
  kind: 'stdio',
  command: 'ignored',
  args: [],
  headers: {},
  sessions: 'project',
}

function plan(checkout: string) {
  const placement = declaredMcpPlacement([
    { name: 'fixture', path: checkout, declarations: [server] },
  ])
  return {
    placement,
    stores: declaredMcpHarnessStorePlan({ HOME: checkout }, placement).checkouts,
  }
}

test('merges Grok and OpenCode entries and excludes their machine-local files', () => {
  const checkout = mkdtempSync(join(tmpdir(), 'declared-mcp-checkout-'))
  mkdirSync(join(checkout, '.grok'))
  writeFileSync(join(checkout, '.grok', 'config.toml'), '[mcp_servers.user]\ncommand = "keep"\n')
  writeFileSync(join(checkout, 'opencode.json'), '{"mcp":{"servers":{"user":{"type":"remote"}}}}')
  const excluded: string[] = []
  try {
    const results = renderCheckoutDeclaredMcp({
      ...plan(checkout),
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
      ...plan(checkout),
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

test('a missing checkout is skipped without recreating it', () => {
  const root = mkdtempSync(join(tmpdir(), 'declared-mcp-missing-'))
  const checkout = join(root, 'gone')
  try {
    expect(
      renderCheckoutDeclaredMcp({
        ...plan(checkout),
        harnesses: new Set(['opencode']),
        check: false,
      }),
    ).toEqual([
      {
        target: `project ${checkout}`,
        changed: false,
        skipped: true,
        detail: 'checkout path does not exist',
      },
    ])
    expect(existsSync(checkout)).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an exclusion failure refuses before writing', () => {
  const checkout = mkdtempSync(join(tmpdir(), 'declared-mcp-exclude-'))
  try {
    const [result] = renderCheckoutDeclaredMcp({
      ...plan(checkout),
      harnesses: new Set(['opencode']),
      check: false,
      tracked: () => false,
      exclude: () => {
        throw new Error('fixture exclusion failed')
      },
    })
    expect(result).toMatchObject({
      refused: true,
      changed: false,
      detail: 'fixture exclusion failed',
    })
    expect(existsSync(join(checkout, 'opencode.json'))).toBe(false)
  } finally {
    rmSync(checkout, { recursive: true, force: true })
  }
})

test('symbolic checkout config targets and parents are refused without following them', () => {
  const checkout = mkdtempSync(join(tmpdir(), 'declared-mcp-symlink-'))
  const outside = mkdtempSync(join(tmpdir(), 'declared-mcp-outside-'))
  const target = join(outside, 'target.json')
  writeFileSync(target, '{}')
  symlinkSync(target, join(checkout, 'opencode.json'))
  symlinkSync(outside, join(checkout, '.grok'))
  try {
    const results = renderCheckoutDeclaredMcp({
      ...plan(checkout),
      harnesses: new Set(['grok', 'opencode']),
      check: false,
      tracked: () => false,
      exclude: () => '/info/exclude',
    })
    expect(results.every(({ refused }) => refused)).toBe(true)
    expect(results.map(({ detail }) => detail)).toEqual([
      `refusing to rewrite symbolic link ${join(checkout, '.grok')}`,
      `refusing to rewrite symbolic link ${join(checkout, 'opencode.json')}`,
    ])
    expect(readFileSync(target, 'utf8')).toBe('{}')
  } finally {
    rmSync(checkout, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})
