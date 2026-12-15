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
import { PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { McpServerDeclaration } from '../../../shared/mcp-server-resolver.ts'
import {
  declaredMcpHarnessStorePlan,
  declaredMcpPlacement,
  selectMachineDeclaredMcpServers,
} from './settings-machine-declared-mcp.ts'
import { renderDeclaredMcpServers } from './settings-machine-declared-mcp-render.ts'
import { harnessMcpFindings } from './settings-machine-mcp-guard.ts'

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

test(`adds hosted declarations only to the managed set and ${PLATFORM_NAME} checkout`, () => {
  const platformPath = `/projects/${PLATFORM_SLUG}`
  const local = [
    { name: PLATFORM_SLUG, path: platformPath, declarations: [server(PLATFORM_SLUG, 'project')] },
    { name: 'stopal', path: '/projects/stopal', declarations: [server('stopal', 'project')] },
  ]
  const hosted = [
    { name: 'starship', declarations: [server('starship', 'project')] },
    { name: 'alephbeis', declarations: [server('alephbeis', 'project')] },
  ]

  const placement = declaredMcpPlacement(
    local,
    PLATFORM_SLUG,
    selectMachineDeclaredMcpServers(local, hosted),
  )

  expect(new Set(placement.managedNames)).toEqual(
    new Set([PLATFORM_SLUG, 'stopal', 'starship', 'alephbeis']),
  )
  expect(
    placement.local.find(({ path }) => path === platformPath)?.servers.map(({ name }) => name),
  ).toEqual(['starship', 'alephbeis', PLATFORM_SLUG, 'stopal'])
  expect(
    placement.local
      .filter(({ path }) => path !== platformPath)
      .flatMap(({ servers }) => servers.map(({ name }) => name)),
  ).not.toContain('starship')
})

test('refuses a duplicate server name across spaces and renders that name nowhere', () => {
  const local = [
    {
      recordId: 'project-a',
      spaceId: 'space-a',
      name: 'alpha',
      path: '/projects/alpha',
      declarations: [server('shared', 'project'), server('alpha', 'project')],
    },
  ]
  const selection = selectMachineDeclaredMcpServers(local, [
    {
      recordId: 'project-b',
      spaceId: 'space-b',
      name: 'beta',
      declarations: [server('shared', 'project'), server('beta', 'project')],
    },
  ])
  const placement = declaredMcpPlacement(local, PLATFORM_SLUG, selection)

  expect(selection.refused).toHaveLength(1)
  expect(selection.refused[0]?.detail).toContain('alpha (space space-a)')
  expect(selection.refused[0]?.detail).toContain('beta (space space-b)')
  expect(placement.managedNames).toEqual(['beta', 'alpha'])
  expect(placement.local.flatMap(({ servers }) => servers.map(({ name }) => name))).not.toContain(
    'shared',
  )
})

test('renders declarations when same-name owners in other spaces declare no servers', () => {
  const selection = selectMachineDeclaredMcpServers(
    [],
    [
      {
        recordId: 'project-a',
        spaceId: 'space-a',
        name: 'shared-project',
        declarations: [server('one', 'project'), server('two', 'project')],
      },
      {
        recordId: 'project-b',
        spaceId: 'space-b',
        name: 'shared-project',
        declarations: [],
      },
      {
        recordId: 'project-c',
        spaceId: 'space-c',
        name: 'shared-project',
        declarations: [],
      },
    ],
  )

  expect(selection.owners).toHaveLength(3)
  expect(selection.renderable.map(({ server }) => server.name)).toEqual(['one', 'two'])
  expect(selection.refused).toEqual([])
})

test('refuses declarations when same-name owners in two spaces both declare servers', () => {
  const selection = selectMachineDeclaredMcpServers(
    [],
    [
      {
        recordId: 'project-a',
        spaceId: 'space-a',
        name: 'shared-project',
        declarations: [server('one', 'project')],
      },
      {
        recordId: 'project-b',
        spaceId: 'space-b',
        name: 'shared-project',
        declarations: [server('two', 'project')],
      },
    ],
  )

  expect(selection.renderable).toEqual([])
  expect(selection.refused).toHaveLength(1)
  expect(selection.refused[0]?.detail).toContain('shared-project (space space-a)')
  expect(selection.refused[0]?.detail).toContain('shared-project (space space-b)')
  expect(selection.refused[0]?.blockedServerNames).toEqual(['one', 'two'])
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

test('one coordinator reports every uninstalled harness', () => {
  const results = renderDeclaredMcpServers({
    environment: { HOME: '/fixture/home', CODEX_HOME: '/fixture/codex' },
    projects: [],
    resolved: new Map(),
    installedHarnesses: new Set(),
    check: true,
  })
  expect(results).toEqual(
    ['claude', 'codex', 'goose', 'grok', 'opencode'].map((harness) => ({
      target: `MCP ${harness}`,
      changed: false,
      detail: `${harness} not installed`,
      skipped: true,
    })),
  )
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
        '/projects/stale': { mcpServers: { one: { command: 'stale-shadow' } } },
      },
    }),
  )
  writeFileSync(
    join(one, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        one: { command: 'shadow-project' },
        retired: { command: '/home/test/.claude/mcp/mcp-run', args: ['retired'] },
        keep: { command: 'keep' },
      },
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
    expect(checked.filter(({ skipped }) => !skipped).every(({ changed }) => changed)).toBe(true)
    expect([
      readFileSync(join(root, '.claude.json'), 'utf8'),
      readFileSync(join(one, '.mcp.json'), 'utf8'),
      readFileSync(join(codex, 'config.toml'), 'utf8'),
    ]).toEqual(before)
    expect(existsSync(join(root, 'state', 'orchestrator', 'settings-backups'))).toBe(false)

    const results = renderDeclaredMcpServers({
      environment: { HOME: root, CODEX_HOME: codex },
      projects,
      resolved: new Map([['one', { name: 'one', url: 'https://one.example.test/mcp' }]]),
      check: false,
    })
    expect(results.filter(({ skipped }) => !skipped).every(({ changed }) => changed)).toBe(true)
    const claude = JSON.parse(readFileSync(join(root, '.claude.json'), 'utf8'))
    expect(claude.mcpServers).toEqual({ keep: { command: 'keep' } })
    expect(claude.projects[one].mcpServers.one).toEqual({
      type: 'http',
      url: 'https://one.example.test/mcp',
      headersHelper: `${PLATFORM_SLUG} mcp headers`,
    })
    expect(claude.projects[platform].mcpServers.one.headersHelper).toBe(
      `${PLATFORM_SLUG} mcp headers`,
    )
    expect(claude.projects['/projects/stale'].mcpServers).toEqual({})
    expect(JSON.parse(readFileSync(join(one, '.mcp.json'), 'utf8')).mcpServers).toEqual({
      keep: { command: 'keep' },
    })
    const retirement = results.find(
      ({ target }) => target === `MCP retired launches ${join(one, '.mcp.json')}`,
    )
    const backupPath = retirement?.detail?.match(/; backup (.+)$/)?.[1]
    expect(backupPath).toBeTruthy()
    const backup = readFileSync(backupPath!, 'utf8')
    expect(JSON.parse(backup).mcpServers.retired.command).toContain('mcp-run')
    writeFileSync(
      join(one, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          keep: { command: 'keep' },
          retiredAgain: { cmd: '/home/test/.claude/mcp/mcp-run', args: ['again'] },
        },
      }),
    )
    const rerendered = renderDeclaredMcpServers({
      environment: { HOME: root, CODEX_HOME: codex },
      projects,
      resolved: new Map([['one', { name: 'one', url: 'https://one.example.test/mcp' }]]),
      check: false,
    })
    expect(JSON.parse(readFileSync(join(one, '.mcp.json'), 'utf8')).mcpServers).toEqual({
      keep: { command: 'keep' },
    })
    const secondBackupPath = rerendered
      .find(({ target }) => target === `MCP retired launches ${join(one, '.mcp.json')}`)
      ?.detail?.match(/; backup (.+)$/)?.[1]
    expect(secondBackupPath).toBeTruthy()
    expect(
      JSON.parse(readFileSync(secondBackupPath!, 'utf8')).mcpServers.retiredAgain.cmd,
    ).toContain('mcp-run')
    const codexConfig = parseToml(readFileSync(join(codex, 'config.toml'), 'utf8')) as {
      mcp_servers: Record<string, Record<string, string>>
    }
    expect(codexConfig.mcp_servers.one).toEqual({
      url: 'https://one.example.test/mcp',
      http_headers_helper: `${PLATFORM_SLUG} mcp headers`,
    })
    expect(codexConfig.mcp_servers.keep).toEqual({ command: 'keep' })
    expect(
      harnessMcpFindings(
        declaredMcpHarnessStorePlan(
          { HOME: root, CODEX_HOME: codex },
          declaredMcpPlacement(projects),
        ),
      ),
    ).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('refuses a symbolic-link project MCP file without changing its target', () => {
  const root = mkdtempSync(join(tmpdir(), 'declared-mcp-symlink-'))
  const project = join(root, 'one')
  const target = join(root, 'outside.json')
  mkdirSync(project)
  writeFileSync(target, JSON.stringify({ mcpServers: { one: { command: 'outside' } } }))
  symlinkSync(target, join(project, '.mcp.json'))
  try {
    const before = readFileSync(target, 'utf8')
    const results = renderDeclaredMcpServers({
      environment: { HOME: root, CODEX_HOME: join(root, '.codex') },
      projects: [{ name: 'one', path: project, declarations: [server('one', 'project')] }],
      resolved: new Map([['one', { name: 'one', url: 'https://one.example.test/mcp' }]]),
      check: false,
    })
    expect(results).toContainEqual({
      target: `MCP claude project ${join(project, '.mcp.json')}`,
      changed: false,
      refused: true,
      detail: `refusing to rewrite symbolic link ${join(project, '.mcp.json')}`,
    })
    expect(readFileSync(target, 'utf8')).toBe(before)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('renders the Codex main server even with no declarations', () => {
  const root = mkdtempSync(join(tmpdir(), 'declared-mcp-built-in-'))
  try {
    renderDeclaredMcpServers({
      environment: { HOME: root, CODEX_HOME: join(root, '.codex') },
      projects: [],
      resolved: new Map(),
      check: false,
    })
    const codex = parseToml(readFileSync(join(root, '.codex', 'config.toml'), 'utf8')) as {
      mcp_servers: Record<string, unknown>
    }
    expect(codex.mcp_servers[PLATFORM_SLUG]).toBeDefined()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the Claude Code and Codex main-server registration paths exist only in machine settings apply', () => {
  const sourceRoot = join(import.meta.dir, '..')
  const production = [...new Bun.Glob('**/*.ts').scanSync({ cwd: sourceRoot })].filter(
    (path) => !path.endsWith('.test.ts'),
  )
  const claudeRegistrationCalls = production.filter(
    (path) =>
      !path.endsWith('settings-machine-mcp-placement.ts') &&
      readFileSync(join(sourceRoot, path), 'utf8').includes(
        'reconcileClaudeMcpPlacementPlanAsync(',
      ),
  )
  const codexRegistrationWrites = production.filter((path) =>
    readFileSync(join(sourceRoot, path), 'utf8').includes(
      '[MCP_SERVER_NAME]: { command: builtIn.command, args: builtIn.args }',
    ),
  )
  expect(claudeRegistrationCalls).toEqual(['settings/settings-machine-apply.ts'])
  expect(codexRegistrationWrites).toEqual(['settings/settings-machine-declared-mcp.ts'])
})
