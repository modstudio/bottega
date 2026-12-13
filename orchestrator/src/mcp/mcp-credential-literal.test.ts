import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  credentialLinesFromRead,
  harnessMcpFindings,
  literalCredentialFindings,
  literalCredentialLines,
  MCP_CREDENTIAL_KEY_PATTERN,
} from './mcp-credential-literal.ts'
import type { McpServerConfig } from './mcp-probe.ts'

test('reports a literal authorization header without rendering its value', () => {
  expect(MCP_CREDENTIAL_KEY_PATTERN.test('X-API-Key')).toBeTrue()
  const servers: Record<string, McpServerConfig> = {
    tracker: { name: 'tracker', headers: { Authorization: 'Bearer literal-credential' } },
  }

  const findings = literalCredentialFindings(servers)
  expect(findings).toEqual([{ server: 'tracker', key: 'Authorization', where: 'header' }])
  const lines = literalCredentialLines('example', findings)
  expect(lines).toHaveLength(1)
  expect(lines[0]).toContain('project example MCP server tracker')
  expect(lines[0]).toContain('header Authorization')
  expect(lines[0]).toContain(`${PLATFORM_SLUG} config set <path>`)
  expect(lines[0]).not.toContain('literal-credential')
  expect(lines[0]).not.toContain('${')
})

test('accepts header and environment references and ignores non-secret keys', () => {
  const servers: Record<string, McpServerConfig> = {
    tracker: {
      name: 'tracker',
      headersHelper: './headers-helper',
      headers: { Authorization: `Bearer \${TOKEN}` },
      env: { GITHUB_KEY: `\${KEY:-x}`, LOG_LEVEL: 'debug' },
    },
  }

  expect(literalCredentialFindings(servers)).toEqual([])
})

test('reports a literal secret-named environment value', () => {
  const servers: Record<string, McpServerConfig> = {
    tracker: { name: 'tracker', env: { GITHUB_TOKEN: 'literal-token' } },
  }

  const findings = literalCredentialFindings(servers)
  expect(findings).toEqual([{ server: 'tracker', key: 'GITHUB_TOKEN', where: 'env' }])
  const lines = literalCredentialLines('example', findings)
  expect(lines[0]).toContain(`${PLATFORM_SLUG} config set <path>`)
  expect(lines[0]).toContain(`${PLATFORM_SLUG} config run --path <path> -- <command>`)
  expect(lines[0]).not.toContain('headersHelper')
  expect(lines[0]).not.toContain('${')
})

test('reports unreadable config results while leaving a missing config silent', () => {
  expect(
    credentialLinesFromRead('example', {
      ok: false,
      path: '/projects/example/.mcp.json',
      reason: 'missing',
    }),
  ).toEqual([])

  expect(
    credentialLinesFromRead('example', {
      ok: false,
      path: '/projects/example/.mcp.json',
      reason: 'invalid',
      detail: 'secret parse detail',
    }),
  ).toEqual([
    'project example .mcp.json at /projects/example/.mcp.json could not be scanned for literal credentials (invalid); fix the file so the check can run',
  ])
})

test('scans every rendered harness store for credential, environment, and shadow findings', () => {
  const root = mkdtempSync(join(tmpdir(), 'harness-mcp-guard-'))
  const project = join(root, 'project')
  const codex = join(root, '.codex')
  const claudePath = join(root, '.claude.json')
  const projectPath = join(project, '.mcp.json')
  const codexPath = join(codex, 'config.toml')
  mkdirSync(project)
  mkdirSync(codex)
  writeFileSync(
    claudePath,
    JSON.stringify({
      mcpServers: { managed: { command: '/tools/mcp-run' } },
      projects: {
        [project]: {
          mcpServers: { managed: { headers: { Authorization: `Bearer \${MCP_TOKEN}` } } },
        },
      },
    }),
  )
  writeFileSync(
    projectPath,
    JSON.stringify({
      mcpServers: {
        managed: { headers: { Authorization: ['Bearer', 'fixture-value'].join(' ') } },
        legacy: { command: 'server', args: ['--env-file', '.env'] },
      },
    }),
  )
  writeFileSync(
    codexPath,
    '[mcp_servers.legacy]\ncommand = "server"\nargs = ["fixturevaluefixturevalue12"]\n',
  )
  try {
    const findings = harnessMcpFindings({
      managedNames: ['managed'],
      claude: {
        path: claudePath,
        topLevelNames: [],
        projectNames: { [project]: ['managed'] },
      },
      projectFiles: [projectPath],
      codex: { path: codexPath, names: ['managed'] },
    })
    expect(new Set(findings.map(({ code }) => code))).toEqual(
      new Set([
        'mcp.harness-credential-literal',
        'mcp.harness-env-reference',
        'mcp.managed-name-shadowed',
      ]),
    )
    expect(findings.every(({ file, server, field }) => file && server && field)).toBe(true)
    expect(JSON.stringify(findings)).not.toContain('fixture-value')
    expect(JSON.stringify(findings)).not.toContain('MCP_TOKEN')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a missing clean set of harness stores has no findings', () => {
  expect(
    harnessMcpFindings({
      managedNames: ['managed'],
      claude: { path: '/missing/.claude.json', topLevelNames: [], projectNames: {} },
      projectFiles: ['/missing/project/.mcp.json'],
      codex: { path: '/missing/.codex/config.toml', names: ['managed'] },
    }),
  ).toEqual([])
})
