import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { MCP_SERVER_NAME, PLATFORM_SLUG, WORKER_MCP_SERVER_NAME } from '../../../shared/brand.ts'
import { BoundExceededError } from '../../../shared/call-budgets.ts'
import {
  captureHarnessMcpFacts,
  classifyMcpRegistration,
  HARNESS_MCP_CATALOGUE,
  type HarnessName,
  harnessInstallRoute,
  type McpServer,
  mcpAddArgv,
  mcpRemoveArgv,
  mutateClaudeMcpRegistration,
  readMcpRegistration,
  reconcileClaudeMcpRegistration,
  registeredCommandResolves,
  SETUP_COMMAND_TIMEOUT_MS,
  type SetupCommandResult,
  setupCommandFailure,
  setupInstallsHarness,
  stableMcpServers,
} from './setup-mcp.ts'
import { linkedWorktreeWriteRefusal } from './setup-registration-write.ts'

const FRONT_DOOR = join('/', 'bin', PLATFORM_SLUG)

const result = (stdout: string, exitCode = 0, stderr = ''): SetupCommandResult => ({
  exitCode,
  stdout,
  stderr,
  timedOut: false,
  error: null,
})

test('Linux harness routes declare curl and goose declares bzip2', () => {
  for (const harness of Object.keys(HARNESS_MCP_CATALOGUE) as HarnessName[]) {
    const route = harnessInstallRoute(harness, 'linux')
    if (!route) continue
    const commands = route.requires?.map(({ command }) => command) ?? []
    if (route.command.includes('curl')) expect(commands, harness).toContain('curl')
    if (harness === 'goose') expect(commands).toContain('bzip2')
  }
})

test('setup installability requires a catalogue entry with a platform route', () => {
  expect(setupInstallsHarness('grok', 'linux')).toBe(true)
  expect(setupInstallsHarness('opencode', 'linux')).toBe(false)
  expect(setupInstallsHarness('custom', 'linux')).toBe(false)
})

test('classifies async setup command deadline and output failures', () => {
  expect(
    setupCommandFailure(
      new BoundExceededError('claude mcp get', 'setup-command', 'deadline', 5_000),
    ),
  ).toEqual({ exitCode: null, stdout: '', stderr: '', timedOut: true, error: null })
  expect(
    setupCommandFailure(
      new BoundExceededError('claude mcp get', 'setup-command', 'output', 1_048_576),
    ),
  ).toEqual({
    exitCode: null,
    stdout: '',
    stderr: '',
    timedOut: false,
    error: 'output exceeded',
  })
  expect(setupCommandFailure(new Error('cannot spawn'))).toEqual({
    exitCode: null,
    stdout: '',
    stderr: '',
    timedOut: false,
    error: 'cannot spawn',
  })
})

test('captures absent and registered CLI read-backs through the bounded runner', () => {
  const calls: { argv: string[]; timeoutMs: number }[] = []
  const runner = (argv: string[], timeoutMs: number) => {
    calls.push({ argv, timeoutMs })
    if (argv.includes('missing'))
      return result('', 1, "Error: No MCP server named 'missing' found.")
    return result(
      JSON.stringify({
        transport: { type: 'stdio', command: FRONT_DOOR, args: ['mcp'] },
      }),
    )
  }
  expect(readMcpRegistration('codex', '/bin/codex', 'orch', runner)).toEqual({
    status: 'registered',
    command: FRONT_DOOR,
    args: ['mcp'],
  })
  expect(readMcpRegistration('codex', '/bin/codex', 'missing' as 'orch', runner)).toEqual({
    status: 'absent',
  })
  expect(calls.every((call) => call.timeoutMs === SETUP_COMMAND_TIMEOUT_MS)).toBe(true)
})

test.each([
  {
    harness: 'codex' as const,
    stdout: '',
    stderr: "Error: No MCP server named 'orch' found.",
  },
  {
    harness: 'claude' as const,
    stdout:
      'No MCP server named "orch". Configured servers: probe (.mcp.json servers are awaiting approval — run `claude` in this directory to review them.)',
    stderr: '',
  },
])('recognizes $harness exact missing-server diagnostic', ({ harness, stdout, stderr }) => {
  expect(
    readMcpRegistration(harness, `/bin/${harness}`, 'orch', () => result(stdout, 1, stderr)),
  ).toEqual({ status: 'absent' })
})

test('recognizes Claude missing-server diagnostics by their exact first-line prefix', () => {
  expect(
    readMcpRegistration('claude', '/bin/claude', 'orch', () =>
      result('No MCP server named "orch".', 1),
    ),
  ).toEqual({ status: 'absent' })
  expect(
    readMcpRegistration('claude', '/bin/claude', 'orch', () =>
      result('No MCP server named "other". Configured servers: probe', 1),
    ),
  ).toEqual({ status: 'unreadable', detail: 'exit code 1' })
  expect(
    readMcpRegistration('claude', '/bin/claude', 'orch', () =>
      result('configuration file not found', 1),
    ),
  ).toEqual({ status: 'unreadable', detail: 'exit code 1' })
})

test('an unreadable MCP command appends only the first stderr line, trimmed and capped', () => {
  const secretStdout = 'SERVER_TOKEN=must-not-appear'
  const longCause = `  no such table: schema_meta${'x'.repeat(220)}  `
  const readback = readMcpRegistration('claude', '/bin/claude', 'orch', () =>
    result(secretStdout, 1, `${longCause}\nsecond stderr line`),
  )
  expect(readback).toEqual({
    status: 'unreadable',
    detail: `exit code 1: ${longCause.trim().slice(0, 200)}`,
  })
  expect(readback.status === 'unreadable' ? readback.detail : '').not.toContain(secretStdout)
})

test('an unreadable MCP command redacts secret-shaped stderr', () => {
  const secret = 'Authorization: Bearer fixture-secret-token'
  const readback = readMcpRegistration('claude', '/bin/claude', 'orch', () => result('', 1, secret))
  expect(readback.status).toBe('unreadable')
  expect(readback.status === 'unreadable' ? readback.detail : '').not.toContain(
    'fixture-secret-token',
  )
  expect(readback.status === 'unreadable' ? readback.detail : '').toContain('[withheld:')
})

test('reads Claude local scope from its descriptive scope line', () => {
  expect(
    readMcpRegistration('claude', '/bin/claude', MCP_SERVER_NAME, () =>
      result(
        `Scope: Local config (private to you in this project)\nCommand: ${FRONT_DOOR}\nArgs: mcp\n`,
      ),
    ),
  ).toEqual({ status: 'registered', command: FRONT_DOOR, args: ['mcp'], scope: 'local' })
})

test('recognizes Grok absence from its successful real empty-list output', () => {
  expect(readMcpRegistration('grok', '/bin/grok', 'orch', () => result('[]'))).toEqual({
    status: 'absent',
  })
})

test.each(['codex', 'claude', 'grok'] as const)(
  '%s does not classify unrelated not-found failures as absent',
  (harness) => {
    const readback = readMcpRegistration(harness, `/bin/${harness}`, 'orch', () =>
      result('', 1, 'configuration file not found'),
    )
    expect(readback).toEqual({
      status: 'unreadable',
      detail: 'exit code 1: configuration file not found',
    })
  },
)

test('rules out timeout and spawn errors before missing-server diagnostics', () => {
  const missing = "Error: No MCP server named 'orch' found."
  expect(
    readMcpRegistration('codex', '/bin/codex', 'orch', () => ({
      ...result('', 1, missing),
      timedOut: true,
    })),
  ).toEqual({ status: 'unreadable', detail: 'timed out' })
  expect(
    readMcpRegistration('codex', '/bin/codex', 'orch', () => ({
      ...result('', 1, missing),
      error: 'spawn failed',
    })),
  ).toEqual({ status: 'unreadable', detail: 'spawn error' })
})

test('captures Grok list rows and marks unsupported harnesses manual', () => {
  const runner = () =>
    result(JSON.stringify([{ name: MCP_SERVER_NAME, command: FRONT_DOOR, args: ['mcp'] }]))
  const server: McpServer = { name: MCP_SERVER_NAME, command: FRONT_DOOR, args: ['mcp'] }
  expect(
    captureHarnessMcpFacts(
      'grok',
      '/bin/grok',
      [server],
      runner,
      () => true,
      () => null,
    ),
  ).toMatchObject({
    support: 'automatic',
    registrations: {
      [MCP_SERVER_NAME]: { status: 'registered', command: FRONT_DOOR, args: ['mcp'] },
    },
  })
  expect(
    captureHarnessMcpFacts(
      'goose',
      '/bin/goose',
      [server],
      runner,
      () => true,
      () => null,
    ),
  ).toEqual({ support: 'manual', registrations: {}, legacyRegistrations: {} })
})

test('classifies missing, different, and matching registrations', () => {
  const server: McpServer = {
    name: MCP_SERVER_NAME,
    command: `/bin/${PLATFORM_SLUG}`,
    args: ['mcp', 'serve'],
  }
  const matching = {
    status: 'registered' as const,
    command: server.command,
    args: server.args,
  }
  expect(classifyMcpRegistration(matching, server, false)).toEqual({
    ...matching,
    status: 'stale',
    detail: 'registered command does not exist',
  })
  expect(
    classifyMcpRegistration(
      {
        status: 'registered',
        command: `/other/${PLATFORM_SLUG}`,
        args: ['mcp', 'serve'],
      },
      server,
      true,
    ),
  ).toEqual({
    status: 'different',
    command: `/other/${PLATFORM_SLUG}`,
    args: ['mcp', 'serve'],
    detail: 'registered command or arguments differ',
  })
  expect(classifyMcpRegistration(matching, server, true)).toEqual(matching)
})

test('resolves registered path commands directly and bare commands through PATH', () => {
  expect(
    registeredCommandResolves(
      `/missing/${PLATFORM_SLUG}`,
      () => false,
      () => '/bin/ignored',
    ),
  ).toBe(false)
  expect(
    registeredCommandResolves(
      PLATFORM_SLUG,
      () => false,
      () => `/usr/local/bin/${PLATFORM_SLUG}`,
    ),
  ).toBe(true)
  expect(
    registeredCommandResolves(
      'missing-command',
      () => true,
      () => null,
    ),
  ).toBe(false)
})

test('linked-worktree registration refusal names the main checkout', () => {
  expect(
    linkedWorktreeWriteRefusal('MCP registrations', '/repo/worktree', false, '/repo'),
  ).toBeNull()
  expect(
    linkedWorktreeWriteRefusal('MCP registrations', '/repo/worktree', true, '/repo'),
  ).toContain('run this command from the main checkout /repo')
})

test('stable persisted registrations share the platform entry', () => {
  const [orch, ask] = stableMcpServers()
  expect(orch).toMatchObject({ name: MCP_SERVER_NAME, args: ['mcp', 'serve'] })
  expect(ask).toMatchObject({
    name: WORKER_MCP_SERVER_NAME,
    command: orch?.command,
    args: ['mcp', 'ask-server'],
  })
})

test('uses each harness exact user-scope add form', () => {
  const server: McpServer = { name: MCP_SERVER_NAME, command: FRONT_DOOR, args: ['mcp'] }
  expect(mcpAddArgv('claude', '/bin/claude', server)).toEqual([
    '/bin/claude',
    'mcp',
    'add',
    '--scope',
    'user',
    MCP_SERVER_NAME,
    '--',
    FRONT_DOOR,
    'mcp',
  ])
  expect(mcpAddArgv('codex', '/bin/codex', server)).toEqual([
    '/bin/codex',
    'mcp',
    'add',
    MCP_SERVER_NAME,
    '--',
    FRONT_DOOR,
    'mcp',
  ])
  expect(mcpAddArgv('grok', '/bin/grok', server)).toContain('user')
  expect(mcpRemoveArgv('claude', '/bin/claude', 'orch')).toEqual([
    '/bin/claude',
    'mcp',
    'remove',
    '--scope',
    'user',
    'orch',
  ])
})

test('reconciles Claude local scope through the project cwd and reports check drift', () => {
  const calls: Array<{ argv: string[]; cwd: string | undefined }> = []
  const runner = (argv: string[], _timeout: number, options?: { cwd?: string }) => {
    calls.push({ argv, cwd: options?.cwd })
    return result(`No MCP server named "${MCP_SERVER_NAME}".\n`, 1)
  }
  const server: McpServer = { name: MCP_SERVER_NAME, command: FRONT_DOOR, args: ['mcp'] }
  expect(
    reconcileClaudeMcpRegistration({
      port: { bin: '/bin/claude', runner },
      server,
      scope: 'local',
      cwd: '/projects/one',
      present: true,
      check: true,
    }),
  ).toEqual({ changed: true, detail: 'would apply' })
  expect(calls).toEqual([
    {
      argv: ['/bin/claude', 'mcp', 'get', MCP_SERVER_NAME],
      cwd: '/projects/one',
    },
  ])
  expect(mcpAddArgv('claude', '/bin/claude', server, 'local')).toContain('local')
  expect(mcpRemoveArgv('claude', '/bin/claude', MCP_SERVER_NAME, 'local')).toContain('local')
})

test('reconcile removes a registered Claude user-scope entry', () => {
  const calls: string[][] = []
  const server: McpServer = { name: MCP_SERVER_NAME, command: FRONT_DOOR, args: ['mcp'] }
  const runner = (argv: string[]) => {
    calls.push(argv)
    return argv.includes('get')
      ? result(`Scope: User config\nCommand: ${FRONT_DOOR}\nArgs: mcp\n`)
      : result('removed')
  }
  expect(
    reconcileClaudeMcpRegistration({
      port: { bin: '/bin/claude', runner },
      server,
      scope: 'user',
      present: false,
      check: false,
    }),
  ).toEqual({ changed: true })
  expect(calls.at(-1)).toEqual(['/bin/claude', 'mcp', 'remove', '--scope', 'user', MCP_SERVER_NAME])
})

test('forced reconcile replaces a Claude entry and refuses a differing post-add readback', () => {
  const calls: string[][] = []
  const server: McpServer = { name: MCP_SERVER_NAME, command: FRONT_DOOR, args: ['mcp'] }
  expect(() =>
    reconcileClaudeMcpRegistration({
      port: {
        bin: '/bin/claude',
        runner: (argv) => {
          calls.push(argv)
          return argv.includes('get')
            ? result('Scope: User config\nCommand: /wrong\nArgs:\n')
            : result('ok')
        },
      },
      server,
      scope: 'user',
      present: true,
      check: false,
      forceReplace: true,
    }),
  ).toThrow('did not match after add')
  expect(calls.map((argv) => argv[2])).toEqual(['remove', 'add', 'get'])
})

test('reconcile preserves the changed-before-add refusal without explicit replacement', () => {
  const server: McpServer = { name: MCP_SERVER_NAME, command: FRONT_DOOR, args: ['mcp'] }
  expect(() =>
    reconcileClaudeMcpRegistration({
      port: {
        bin: '/bin/claude',
        runner: () => result('Scope: User config\nCommand: /wrong\nArgs:\n'),
      },
      server,
      scope: 'user',
      present: true,
      check: false,
      refuseChangedBeforeAdd: true,
    }),
  ).toThrow('changed before add')
})

test('mutates a decided Claude scope without a CLI readback', () => {
  const calls: string[][] = []
  const server: McpServer = { name: MCP_SERVER_NAME, command: FRONT_DOOR, args: ['mcp'] }
  mutateClaudeMcpRegistration({
    port: {
      bin: '/bin/claude',
      runner: (argv) => {
        calls.push(argv)
        return result('')
      },
    },
    server,
    action: 'add',
    scope: 'local',
    cwd: '/projects/one',
  })
  expect(calls).toEqual([
    ['/bin/claude', 'mcp', 'add', '--scope', 'local', MCP_SERVER_NAME, '--', FRONT_DOOR, 'mcp'],
  ])
})
