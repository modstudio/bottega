import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Project } from '../project/projects.ts'
import { harnessMcpFindings, registeredMcpGuardLines } from './settings-machine-mcp-guard.ts'

test('scans every rendered harness store for credentials, references, and shadows', () => {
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
        inlineEnv: { command: 'server', args: ['--env-file=.env'] },
        pathOnly: { command: 'server', args: ['/Users/x/Projects/app/scripts/mcp/run'] },
      },
    }),
  )
  writeFileSync(
    codexPath,
    '[mcp_servers.legacy]\ncommand = "server"\nargs = ["--token", "aaaabbbb.ccccdddd.eeeeffff"]\n',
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
    expect(
      findings.some(
        (finding) =>
          finding.code === 'mcp.harness-env-reference' &&
          finding.server === 'inlineEnv' &&
          finding.field.endsWith('args[0]'),
      ),
    ).toBe(true)
    expect(findings.some((finding) => 'server' in finding && finding.server === 'pathOnly')).toBe(
      false,
    )
    expect(JSON.stringify(findings)).not.toContain('fixture-value')
    expect(JSON.stringify(findings)).not.toContain('MCP_TOKEN')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('reports each existing unreadable user store without exposing its contents', () => {
  const root = mkdtempSync(join(tmpdir(), 'harness-mcp-unreadable-'))
  const codex = join(root, '.codex')
  const claudePath = join(root, '.claude.json')
  const codexPath = join(codex, 'config.toml')
  mkdirSync(codex)
  writeFileSync(claudePath, '{')
  writeFileSync(codexPath, '[mcp_servers.invalid')
  try {
    expect(
      harnessMcpFindings({
        managedNames: [],
        claude: { path: claudePath, topLevelNames: [], projectNames: {} },
        projectFiles: [],
        codex: { path: codexPath, names: [] },
      }),
    ).toEqual([
      { code: 'mcp.harness-store-unreadable', file: claudePath },
      { code: 'mcp.harness-store-unreadable', file: codexPath },
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('doctor lines present harness findings as warnings without values', () => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-guard-doctor-'))
  const projectPath = join(root, 'project')
  mkdirSync(projectPath)
  writeFileSync(
    join(projectPath, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        managed: { headers: { Authorization: ['Bearer', 'fixture-value'].join(' ') } },
      },
    }),
  )
  const project = {
    recordId: '01990000-0000-7000-8000-000000000001',
    name: 'project',
    path: projectPath,
    stack: null,
    canon: false,
    retiredAt: null,
    settings: {
      mcp: {
        servers: [
          {
            name: 'managed',
            kind: 'http',
            url: 'project/mcp/url',
            headers: {},
            sessions: 'project',
          },
        ],
      },
    },
  } satisfies Project
  try {
    const lines = registeredMcpGuardLines({ HOME: root, CODEX_HOME: join(root, '.codex') }, [
      project,
    ])
    expect(lines.every((line) => line.startsWith('WARNING mcp.'))).toBe(true)
    expect(lines.some((line) => line.includes('mcp.harness-credential-literal'))).toBe(true)
    expect(lines.some((line) => line.includes('mcp.managed-name-shadowed'))).toBe(true)
    expect(lines.join('\n')).not.toContain('fixture-value')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
