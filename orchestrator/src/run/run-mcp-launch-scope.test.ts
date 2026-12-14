import { afterEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import type { Agent } from '../agent/agents.ts'
import { type Project, upsertProject } from '../project/projects.ts'
import { PROJECT_RELATIVE_NO_TREE_REASON } from '../sandbox/mcp-reader-scope.ts'
import {
  PROJECT_MCP_WRITER_TOOLS_ADVICE,
  PROJECT_MCP_WRITER_WITHHELD_ADVICE,
  PROJECT_MCP_WRITER_WITHHELD_REASON,
  type ProjectMcpSelection,
  projectMcpWriterRemedy,
  selectProjectMcpServers,
} from '../sandbox/project-mcp-scope.ts'
import { acpProjectMcpServers } from '../transport/transport-acp-mcp.ts'
import {
  declaredSelection,
  mergeLaunchMcpScopeLines,
  projectSelectionForLaunch,
  relayProjectMcpSelection,
  withheldScopeLine,
  workerMcpLaunchScope,
  workerMcpLaunchSelection,
  writerProxyRoute,
} from './run-mcp-launch-scope.ts'

const roots: string[] = []
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true })
})

test('a Codex reader uses the policy proxy for a declared HTTP server', async () => {
  const declaration = {
    name: 'starship',
    kind: 'http' as const,
    url: 'starship/mcp/url',
    headers: { Authorization: { path: 'starship/mcp/token', scheme: 'Bearer' as const } },
    sessions: 'project' as const,
  }
  const starship = {
    name: 'starship',
    path: '/projects/starship',
    settings: { mcp: { servers: [declaration] } },
  } as unknown as Project
  const selected = await declaredSelection(
    starship,
    '/runs/starship',
    false,
    [starship],
    async () => ({
      kind: 'resolved',
      project: 'starship',
      launch: {
        kind: 'http',
        url: 'https://starship.example.test/mcp',
        headers: { Authorization: 'Bearer named-fake-worker-token' },
        secretPaths: ['starship/mcp/token'],
      },
    }),
  )
  expect(selected?.servers.starship).toMatchObject({
    args: expect.arrayContaining([
      'mcp',
      'connect',
      'starship',
      '--policy',
      'reader',
      '--project',
      'starship',
      '--tree',
      '/runs/starship',
    ]),
  })
  expect(selected?.servers.starship).not.toHaveProperty('url')
  expect(selected?.servers.starship).not.toHaveProperty('http_headers_helper')
  expect(JSON.stringify(selected)).not.toContain('named-fake-worker-token')
})

test('a Grok reader uses a declared selection without a tree MCP entry', async () => {
  const checkout = mkdtempSync(join(tmpdir(), 'orch-grok-declared-'))
  roots.push(checkout)
  execFileSync('git', ['init', '--quiet'], { cwd: checkout })
  const projectName = `grok-declared-${newRecordId()}`
  upsertProject({
    recordId: newRecordId(),
    name: projectName,
    path: checkout,
    settings: {
      mcp: {
        servers: [
          {
            name: projectName,
            kind: 'stdio',
            command: '/bin/true',
            args: [],
            env: {},
            headers: {},
            sessions: 'project',
          },
        ],
      },
    },
  })

  const scope = await launch('grok', 'cli', true, checkout, {
    writesJob: false,
    callerCwd: checkout,
  })
  expect(scope.config).toEqual({})
  expect(scope.declared).toBeTrue()
  expect(scope.grok?.[projectName]).toEqual(scope.projectSelection?.servers[projectName])
  expect(scope.grok?.[projectName]).toMatchObject({
    args: expect.arrayContaining(['mcp', 'connect', projectName, '--policy', 'reader']),
  })
})

function tree(servers: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), 'orch-mcp-launch-'))
  roots.push(root)
  writeFileSync(join(root, '.mcp.json'), JSON.stringify({ mcpServers: servers }))
  return root
}

const launch = (
  agent: string,
  transport: string,
  usingMcp: boolean,
  cwd: string,
  opts?: { writesJob?: boolean; hasProjectTree?: boolean; callerCwd?: string },
) =>
  workerMcpLaunchScope({
    agent: { name: agent, harness: agent } as Agent,
    transport,
    usingMcp,
    writesJob: opts?.writesJob ?? true,
    hasProjectTree: opts?.hasProjectTree ?? true,
    callerCwd: opts?.callerCwd ?? cwd,
    cwd,
    connection: null,
  })

test('a writing launch reads the tree and names the same direct server for every harness', async () => {
  const cwd = tree({ local: { command: './bin/local', args: ['--serve'] } })
  const codex = await launch('codex', 'cli', true, cwd)
  expect(Object.keys(codex.config)).toEqual(['local'])
  expect(codex.projectSelection).toEqual({
    kind: 'direct',
    servers: { local: { command: join(cwd, 'bin/local'), args: ['--serve'], cwd } },
    withheld: [],
  })
  expect(codex.codex?.servers).toEqual({
    local: { command: join(cwd, 'bin/local'), args: ['--serve'], cwd },
  })

  const goose = await launch('goose', 'acp', true, cwd)
  expect(goose.projectSelection).toEqual(codex.projectSelection)
  expect(goose.codex).toBeNull()
})

test('an MCP launch reports checkout header names missing from its tree config', async () => {
  const checkout = tree({
    tracker: {
      url: 'https://checkout.test/mcp',
      headers: { Authorization: 'FAKE_FIXTURE_HEADER_VALUE' },
    },
  })
  execFileSync('git', ['init', '--quiet'], { cwd: checkout })
  const cwd = join(checkout, '.claude', 'worktrees', 'header-mismatch')
  mkdirSync(cwd, { recursive: true })
  writeFileSync(
    join(cwd, '.mcp.json'),
    JSON.stringify({ mcpServers: { tracker: { url: 'https://tree.test/mcp' } } }),
  )
  upsertProject({
    recordId: newRecordId(),
    name: 'header-mismatch-fixture',
    path: checkout,
    settings: {},
  })

  const scope = await launch('codex', 'cli', true, cwd, { callerCwd: checkout })
  expect(scope.headerMismatches).toEqual([
    {
      server: 'tracker',
      headerNames: ['Authorization'],
      remedy:
        "regenerate the tree's MCP config after the tree .env exists, or declare mcp.writer_tools for the server",
    },
  ])
  expect(JSON.stringify(scope.headerMismatches)).not.toContain('FAKE_FIXTURE_HEADER_VALUE')
  const header = mergeLaunchMcpScopeLines(null, 'cli', 'codex', scope)
  expect(header).toContain(
    'MCP scope: tracker tree config lacks checkout header names Authorization',
  )
  expect(header).not.toContain('FAKE_FIXTURE_HEADER_VALUE')
  expect(
    (await launch('codex', 'cli', false, cwd, { callerCwd: checkout })).headerMismatches,
  ).toEqual([])
})

test('an MCP launch reports an invalid checkout config instead of an empty comparison', async () => {
  const checkout = mkdtempSync(join(tmpdir(), 'orch-mcp-checkout-invalid-'))
  roots.push(checkout)
  writeFileSync(join(checkout, '.mcp.json'), '{not valid json')
  execFileSync('git', ['init', '--quiet'], { cwd: checkout })
  const cwd = join(checkout, '.claude', 'worktrees', 'invalid-checkout-config')
  mkdirSync(cwd, { recursive: true })
  writeFileSync(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: {} }))
  upsertProject({
    recordId: newRecordId(),
    name: 'invalid-checkout-config-fixture',
    path: checkout,
    settings: {},
  })

  const scope = await launch('codex', 'cli', true, cwd, { callerCwd: checkout })
  const checkoutConfigPath = join(checkout, '.mcp.json')
  expect(scope.headerMismatches).toEqual([
    {
      checkoutConfigPath,
      reason: 'invalid',
      remedy: `fix or remove ${checkoutConfigPath}, then rerun`,
    },
  ])
  expect(mergeLaunchMcpScopeLines(null, 'cli', 'codex', scope)).toBe(
    `MCP scope: could not check checkout MCP config ${checkoutConfigPath}: invalid; fix or remove ${checkoutConfigPath}, then rerun`,
  )
})

test('inline credentials are withheld from the selection rather than rendered', async () => {
  const cwd = tree({ secret: { command: 'secret-env', env: { TOKEN: 'literal-secret' } } })
  const scope = await launch('goose', 'acp', true, cwd)
  expect(scope.projectSelection).toEqual({
    kind: 'direct',
    servers: {},
    withheld: [
      {
        name: 'secret',
        reason: PROJECT_MCP_WRITER_WITHHELD_REASON,
        advice: PROJECT_MCP_WRITER_TOOLS_ADVICE.replace('<server>', 'secret'),
        remedy: projectMcpWriterRemedy(null),
      },
    ],
  })
  expect(JSON.stringify(scope.projectSelection)).not.toContain('literal-secret')
})

test('a Grok CLI writer receives its credentialed project server through the writer proxy', async () => {
  const cwd = tree({
    tracker: { command: 'tracker-server', env: { TRACKER_TOKEN: 'literal-secret' } },
  })
  execFileSync('git', ['init', '--quiet'], { cwd })
  upsertProject({
    recordId: newRecordId(),
    name: 'grok-writer-proxy-fixture',
    path: cwd,
    settings: { mcp: { writer_tools: { tracker: ['update-task'] } } },
  })
  const scope = await launch('grok', 'cli', true, cwd)
  expect(scope.projectSelection?.withheld).toEqual([])
  expect(scope.grok?.tracker).toMatchObject({
    args: expect.arrayContaining(['writer', 'grok-writer-proxy-fixture', 'tracker', cwd]),
  })
  expect(JSON.stringify(scope.grok)).not.toContain('literal-secret')
  expect(scope.credentialLines).toHaveLength(1)
  expect(scope.credentialLines[0]).toContain('project grok-writer-proxy-fixture MCP server tracker')
  expect(scope.credentialLines[0]).toContain('env TRACKER_TOKEN')
  expect(scope.credentialLines[0]).not.toContain('literal-secret')
  expect(scope.credentialLines[0]).not.toContain('${')
})

test('the selection-only entry derives the same selection as a full launch scope', async () => {
  const cwd = tree({ local: { command: './bin/local', args: ['--serve'] } })
  const writes = await workerMcpLaunchSelection({
    usingMcp: true,
    writesJob: true,
    hasProjectTree: true,
    callerCwd: cwd,
    cwd,
    writerProxy: writerProxyRoute('goose', 'acp'),
  })
  expect(writes).toEqual((await launch('goose', 'acp', true, cwd)).projectSelection)
  const reads = await workerMcpLaunchSelection({
    usingMcp: true,
    writesJob: false,
    hasProjectTree: true,
    callerCwd: cwd,
    cwd,
    writerProxy: writerProxyRoute('goose', 'acp'),
  })
  expect(reads?.kind).toBe('reader')
  expect(
    await workerMcpLaunchSelection({
      usingMcp: false,
      writesJob: true,
      hasProjectTree: true,
      callerCwd: cwd,
      cwd,
      writerProxy: writerProxyRoute('goose', 'acp'),
    }),
  ).toBeNull()
})

test('a run downgraded off MCP after the selection was decided attaches nothing on ACP', async () => {
  const cwd = tree({ local: { command: './bin/local', args: ['--serve'] } })
  const scope = await launch('goose', 'acp', true, cwd)
  const downgraded = projectSelectionForLaunch(false, scope.projectSelection)
  expect(downgraded).toBeNull()
  expect(acpProjectMcpServers(downgraded)).toEqual([])
})

test(`an srt selection relays each ${PLATFORM_SLUG} connect entry and retains its host launch`, () => {
  const selection: ProjectMcpSelection = {
    kind: 'reader',
    servers: {
      stopal: {
        command: `/bin/${PLATFORM_SLUG}`,
        args: [
          'mcp',
          'connect',
          'stopal',
          '--policy',
          'reader',
          '--project',
          'stopal',
          '--tree',
          '/runs/stopal',
        ],
      },
    },
    withheld: [],
  }
  const relayed = relayProjectMcpSelection(selection)
  expect(relayed.hostServers.stopal).toEqual(selection.servers.stopal)
  expect(relayed.selection.servers.stopal).toMatchObject({
    command: `/bin/${PLATFORM_SLUG}`,
    args: ['mcp', 'relay', 'stopal'],
    env_vars: expect.arrayContaining(['BOTTEGA_MCP_RELAY_URL', 'BOTTEGA_RUN_TOKEN']),
  })
})

test(`an srt selection relays only ${PLATFORM_SLUG} connect entries in a mixed selection`, () => {
  const plain = { command: '/bin/plain', args: ['serve'], cwd: '/runs/tree' }
  const http = { url: 'https://example.test/mcp' }
  const relayed = relayProjectMcpSelection({
    kind: 'direct',
    servers: {
      connected: { command: `/bin/${PLATFORM_SLUG}`, args: ['mcp', 'connect', 'connected'] },
      plain,
      http,
    },
    withheld: [],
  })

  expect(relayed.hostServers).toEqual({
    connected: { command: `/bin/${PLATFORM_SLUG}`, args: ['mcp', 'connect', 'connected'] },
  })
  expect(relayed.selection.servers.connected).toMatchObject({ args: ['mcp', 'relay', 'connected'] })
  expect(relayed.selection.servers.plain).toEqual(plain)
  expect(relayed.selection.servers.http).toEqual(http)
})

test('MCP off leaves every rendering empty', async () => {
  const cwd = tree({ local: { command: './bin/local' } })
  const scope = await launch('codex', 'cli', false, cwd)
  expect(scope.projectSelection).toBeNull()
  expect(scope.codex).toBeNull()
  expect(scope.allowlist).toEqual([])
})

test('only a transport or harness that renders the selection reports the servers it withheld', () => {
  const selection: ProjectMcpSelection = {
    kind: 'direct',
    servers: {},
    withheld: [
      {
        name: 'secret',
        reason: PROJECT_MCP_WRITER_WITHHELD_REASON,
        advice: PROJECT_MCP_WRITER_WITHHELD_ADVICE,
      },
    ],
  }
  expect(withheldScopeLine('acp', 'goose', selection)).toBe(
    'MCP scope: goose withheld secret (inline env/headers, a headersHelper, or no launch definition); writing workers cannot receive these; run as a reader through the proxy, or declare the server without them',
  )
  // Codex CLI renders its own header. Grok CLI rewrites its run home from the
  // selection, so it gets this line. Any other CLI renders no selection.
  expect(withheldScopeLine('cli', 'codex', selection)).toBeNull()
  expect(withheldScopeLine('cli', 'grok', selection)).toBe(
    'MCP scope: grok withheld secret (inline env/headers, a headersHelper, or no launch definition); writing workers cannot receive these; run as a reader through the proxy, or declare the server without them',
  )
  expect(withheldScopeLine('cli', 'opencode', selection)).toBeNull()
  expect(withheldScopeLine('acp', 'goose', null)).toBeNull()
})

test('a Grok CLI reader reports a project-relative server withheld without a tree', () => {
  const selection = selectProjectMcpServers(
    'reader',
    {
      boost: { name: 'boost', command: 'scripts/mcp/boost' },
      bun: { name: 'bun', command: 'bun' },
    },
    { name: 'starship', path: '/project', settings: {} },
    '/isolate',
    false,
    writerProxyRoute('grok', 'cli'),
  )
  expect(selection?.kind).toBe('reader')
  expect((selection?.withheld ?? []).map((entry) => entry.name)).toEqual(['boost'])
  const line = withheldScopeLine('cli', 'grok', selection)
  expect(line).toContain('boost')
  expect(line).toContain(PROJECT_RELATIVE_NO_TREE_REASON)
})
