import { expect, spyOn, test } from 'bun:test'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { type Command, CommanderError } from 'commander'
import { FROZEN_ENV_NAMES, PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { PublicCommandInvocation } from '../../../shared/commander-public-path.ts'
import { CALLER_ENVIRONMENT_KEY, recordCallerToken } from '../../../shared/record-caller.ts'
import { refusal } from '../../../shared/refusal.ts'
import { readStoreLockRefusalsSince } from '../../../shared/store-lock-refusal-log.ts'
import { dir } from '../../test/fixtures/store.ts'
import { installResolvedOverrideRequest } from '../../test/override-install.ts'
import { write } from '../commands/support.ts'
import {
  MIGRATION_DRAIN_REFUSAL_EXIT_CODE,
  MigrationDrainRefusalError,
} from '../database/database-commands.ts'
import {
  installOverrideRequest,
  overrideRequestType,
} from '../refusal-override/refusal-override-pass.ts'
import { projectProxyServers, relayedProjectProxyArgs } from '../sandbox/mcp-reader-scope.ts'
import { CLI_COMMANDS } from './args.ts'
import {
  isHelpShapedInvocation,
  isStoreFreeInvocation,
  runCliEntryForTest,
  storeFreeInvocationArgv,
} from './orch.ts'
import {
  exitCodeFor,
  invocationSkipsSessionStamp,
  lockedStoreMessage,
  program,
  run,
  usesReadOnlyStoreHandle,
} from './program.ts'

test('the outer CLI classifies every informational invocation without consulting the store', () => {
  for (const argv of [
    [],
    ['help'],
    ['--help'],
    ['-h'],
    ['jobs', '--help'],
    ['jobs', '-h'],
    ['--version'],
  ]) {
    expect(isHelpShapedInvocation(argv)).toBeTrue()
  }
  expect(isHelpShapedInvocation(['jobs'])).toBeFalse()
  expect(isStoreFreeInvocation(['setup', 'facts', '--json'])).toBeTrue()
  expect(isStoreFreeInvocation(['setup', 'apply', '--yes'])).toBeTrue()
  expect(isStoreFreeInvocation(['setup', 'plan', '--json'])).toBeTrue()
  expect(isStoreFreeInvocation(['setup', 'restore', '/backup'])).toBeTrue()
  expect(isStoreFreeInvocation(['record', 'use', 'https://api.example.test'])).toBeTrue()
  expect(isStoreFreeInvocation(['setup'])).toBeTrue()
  expect(isStoreFreeInvocation(['release', 'check', 'v0.2.0'])).toBeTrue()
  expect(isStoreFreeInvocation(['journal', '--json'])).toBeTrue()
  expect(isStoreFreeInvocation(['migrate', '--dry-run', '--json'])).toBeTrue()
  expect(isStoreFreeInvocation(['store-path'])).toBeTrue()
  expect(isStoreFreeInvocation(['load', 'sample'])).toBeTrue()
  expect(isStoreFreeInvocation(['config', 'get', 'delegation.review', '--json'])).toBeTrue()
  expect(isStoreFreeInvocation(['config', 'list', '--machine', '--json'])).toBeTrue()
  expect(
    isStoreFreeInvocation(['gate', 'check', '--enabled'], {
      BOTTEGA_GATE_FACTS: '/tmp/facts.json',
    }),
  ).toBeTrue()
  expect(
    isStoreFreeInvocation(['check', '--enabled'], { BOTTEGA_GATE_FACTS: '/tmp/facts.json' }),
  ).toBeFalse()
  expect(
    storeFreeInvocationArgv(['check', '--enabled'], {
      ownerPath: ['check'],
      publicPath: ['gate', 'check'],
    }),
  ).toEqual(['gate', 'check', '--enabled'])
})

test('confined reader and writer MCP relay clients do not open the store', () => {
  for (const policy of ['reader', 'writer'] as const) {
    const name = `${policy}-server`
    const entry = projectProxyServers([name], policy, 'fixture-project', '/fixture/tree')[name]!
    const relayArgs = relayedProjectProxyArgs(entry, name)!
    const mcpIndex = relayArgs.indexOf('mcp')

    expect(mcpIndex).not.toBe(-1)
    const confinedArgv = relayArgs.slice(mcpIndex)
    expect(
      storeFreeInvocationArgv(['mcp-relay', name], {
        ownerPath: ['mcp-relay'],
        publicPath: ['mcp', 'relay'],
      }),
    ).toEqual(confinedArgv)
    expect(isStoreFreeInvocation(confinedArgv)).toBeTrue()
    expect(isStoreFreeInvocation(['mcp-relay', name])).toBeTrue()
  }
  expect(isStoreFreeInvocation(['mcp', 'connect', 'reader-server'])).toBeFalse()
  expect(isStoreFreeInvocation(['mcp', 'serve'])).toBeFalse()
})

test('public routes preserve every store-free owner invocation at the executable entry', async () => {
  const routes = [
    { argv: ['monitor', '--help'], ownerPath: ['monitor'], publicPath: ['machine', 'monitor'] },
    {
      argv: ['record', 'use', 'https://api.example.test'],
      ownerPath: ['record'],
      publicPath: ['record'],
    },
    { argv: ['setup'], ownerPath: ['setup'], publicPath: ['machine', 'setup'] },
    { argv: ['setup', 'apply', '--yes'], ownerPath: ['setup'], publicPath: ['machine', 'setup'] },
    { argv: ['setup', 'plan', '--json'], ownerPath: ['setup'], publicPath: ['machine', 'setup'] },
    {
      argv: ['setup', 'restore', '/backup'],
      ownerPath: ['setup'],
      publicPath: ['machine', 'setup'],
    },
    { argv: ['setup', 'facts', '--json'], ownerPath: ['setup'], publicPath: ['machine', 'setup'] },
    {
      argv: ['test-substance', 'judge'],
      ownerPath: ['test-substance'],
      publicPath: ['gate', 'test-substance'],
    },
    {
      argv: ['board-head', 'judge'],
      ownerPath: ['board-head'],
      publicPath: ['gate', 'board-head'],
    },
    {
      argv: ['hub-import', 'judge'],
      ownerPath: ['hub-import'],
      publicPath: ['gate', 'hub-import'],
    },
    {
      argv: ['release', 'check', 'v0.2.0'],
      ownerPath: ['release', 'check'],
      publicPath: ['release', 'check'],
    },
    {
      argv: ['journal', '--json'],
      ownerPath: ['journal'],
      publicPath: ['machine', 'journal'],
    },
    {
      argv: ['store-path'],
      ownerPath: ['store-path'],
      publicPath: ['machine', 'store-path'],
    },
    { argv: ['check', '--enabled'], ownerPath: ['check'], publicPath: ['gate', 'check'] },
    { argv: ['mcp-relay', 'stopal'], ownerPath: ['mcp-relay'], publicPath: ['mcp', 'relay'] },
  ] satisfies Array<{ argv: string[] } & PublicCommandInvocation>
  const env = { [FROZEN_ENV_NAMES.gateFacts]: '/tmp/facts.json' }

  for (const { argv, ownerPath, publicPath } of routes) {
    let receivedStoreFree = false
    expect(
      await runCliEntryForTest(
        argv,
        async (_args, storeFree) => {
          receivedStoreFree = storeFree
          return 0
        },
        { ownerPath, publicPath },
        env,
      ),
    ).toBe(0)
    expect(receivedStoreFree, `${publicPath.join(' ')} must remain store-free`).toBeTrue()
  }
})

test('canon command recognition is pinned to the Commander registry', () => {
  const registered = new Set([
    'init-db',
    ...program.commands.flatMap((command) => [command.name(), ...command.aliases()]),
  ])
  expect([...CLI_COMMANDS].sort()).toEqual([...registered].sort())
})

test('every mandatory option is marked required in help', () => {
  const visit = (command: typeof program): void => {
    const help = command.createHelp()
    for (const option of help.visibleOptions(command)) {
      if (option.mandatory) expect(help.optionDescription(option)).toEndWith('(required)')
    }
    for (const child of command.commands) visit(child)
  }

  visit(program)
})

test('run scopes real command actions to the public CLI path and restores the parent caller', async () => {
  const parentCaller = process.env[CALLER_ENVIRONMENT_KEY]
  const observed: string[] = []
  const storePath = program.commands.find((command) => command.name() === 'store-path')!
  storePath.hook('postAction', () => void observed.push(recordCallerToken()))
  const invocation = { ownerPath: ['store-path'], publicPath: ['machine', 'store-path'] }

  try {
    delete process.env[CALLER_ENVIRONMENT_KEY]
    expect(await run(['store-path'], invocation)).toBe(0)
    expect(observed.at(-1)).toBe('cli:machine/store-path')
    expect(process.env[CALLER_ENVIRONMENT_KEY]).toBeUndefined()

    process.env[CALLER_ENVIRONMENT_KEY] = 'hook:parent'
    expect(await run(['store-path'], invocation)).toBe(0)
    expect(observed.at(-1)).toBe('cli:machine/store-path.hook:parent')
    expect(process.env[CALLER_ENVIRONMENT_KEY]).toBe('hook:parent')
  } finally {
    if (parentCaller === undefined) delete process.env[CALLER_ENVIRONMENT_KEY]
    else process.env[CALLER_ENVIRONMENT_KEY] = parentCaller
  }
})

test('the retired top-level probe spelling is not registered', () => {
  expect(program.commands.some((command) => command.name() === 'probe')).toBeFalse()
})

test('workflow next refuses a repeated single-value option before its floor runs', async () => {
  const workflow = program.commands.find((command) => command.name() === 'workflow')!
  const next = workflow.commands.find((command) => command.name() === 'next')!
  let floorRan = false
  const errors: string[] = []
  const output = next.configureOutput()
  next.hook('preAction', () => {
    floorRan = true
  })

  next.configureOutput({ ...output, writeErr: (value) => errors.push(value) })
  try {
    expect(await run(['workflow', 'next', '--gate', 'gate-1', '--gate', 'gate-2'])).toBe(2)
    expect(errors.join('')).toContain(
      '--gate may be supplied only once; received gate-1 and gate-2',
    )
    expect(floorRan).toBeFalse()
  } finally {
    next.configureOutput(output)
  }
})

test('run resets repeat state after parsing fails before an action', async () => {
  expect(await run(['load', '--since', '1h', '--unknown'])).toBe(2)
  expect(await run(['load', '--since', '1h', '--json'])).not.toBe(2)
})

test('an unknown command keeps exit 2 and migration drain refusals carry their declared code', async () => {
  expect(exitCodeFor(new CommanderError(1, 'commander.unknownCommand', 'unknown command'))).toBe(2)
  expect(await run(['definitely-not-a-command'])).toBe(2)
  expect(exitCodeFor(new MigrationDrainRefusalError(refusal('test.fixture', 'draining')))).toBe(
    MIGRATION_DRAIN_REFUSAL_EXIT_CODE,
  )
})

test('run drains output written before a command action throws', async () => {
  const command = program.command('write-then-throw-fixture').action(() => {
    write('started turn 44\n')
    throw new Error('post-write failure')
  })
  const chunks: string[] = []
  let delivered = false
  const stdout = spyOn(process.stdout, 'write').mockImplementation(((
    chunk: string | Uint8Array,
    encodingOrCallback?: unknown,
    callback?: unknown,
  ) => {
    chunks.push(String(chunk))
    const done =
      typeof encodingOrCallback === 'function'
        ? encodingOrCallback
        : typeof callback === 'function'
          ? callback
          : undefined
    setTimeout(() => {
      delivered = true
      done?.()
    }, 0)
    return true
  }) as typeof process.stdout.write)
  const error = spyOn(console, 'error').mockImplementation(() => {})
  try {
    expect(await run(['write-then-throw-fixture'])).toBe(1)
    expect(chunks.join('')).toBe('started turn 44\n')
    expect(delivered).toBeTrue()
  } finally {
    stdout.mockRestore()
    error.mockRestore()
    const commands = program.commands as Command[]
    commands.splice(commands.indexOf(command), 1)
  }
})

test('run query verbs use the read-only store handle', () => {
  expect(usesReadOnlyStoreHandle(['runs', '--json'])).toBeTrue()
  expect(usesReadOnlyStoreHandle(['run', '01990000-0000-7000-8000-000000000001'])).toBeTrue()
  expect(usesReadOnlyStoreHandle(['result', '1'])).toBeTrue()
  expect(usesReadOnlyStoreHandle(['run', '--receipt', '42'])).toBeTrue()
  expect(usesReadOnlyStoreHandle(['result', '--quiet', '1'])).toBeTrue()
  expect(usesReadOnlyStoreHandle(['gate-facts', '--out', '/tmp/facts.json'])).toBeTrue()
  expect(usesReadOnlyStoreHandle(['wait', '1'])).toBeFalse()
  expect(usesReadOnlyStoreHandle(['run', 'wait', '1'])).toBeFalse()
  expect(usesReadOnlyStoreHandle(['monitor'])).toBeFalse()
})

test('a failed holder inspection cannot hide the original database lock refusal', async () => {
  const message = await lockedStoreMessage(
    { code: 'SQLITE_BUSY' },
    {
      inspect: async () => {
        throw new Error('shared-memory file is unreadable')
      },
    },
  )
  expect(message).toContain('database write refused: database is locked')
  expect(message).toContain(
    'holder: unknown (lock-holder inspection failed: shared-memory file is unreadable)',
  )
  expect(message).toContain('then retry the command')
})

test("a locked orchestrator store refusal names the sampled holder's pid and summarized command", async () => {
  const message = await lockedStoreMessage(
    { code: 'SQLITE_BUSY' },
    {
      argv: ['run', 'start', '--token', 'fixture'],
      inspect: async () => ({
        supported: true,
        classification: 'held',
        holderPid: 4242,
        sampleCount: 5,
        samples: [4242, 4242, 4242, 4242, 4242],
      }),
      commandOf: (pid) =>
        `/opt/bun /opt/orchestrator/src/cli/orch.ts run start --pid ${pid} --token fixture`,
    },
  )
  expect(message).toContain('store: ')
  expect(message).toContain('holder: pid 4242; command bun orch.ts')
  expect(message).toContain('then retry the command')
  expect(
    readStoreLockRefusalsSince('1970-01-01T00:00:00.000Z').filter(
      (entry) => entry.holderPid === 4242,
    ),
  ).toEqual([
    {
      at: expect.any(String),
      caller: null,
      code: 'SQLITE_BUSY',
      errno: null,
      store: expect.any(String),
      holderCommand: 'bun orch.ts',
      holderUnavailable: null,
      holderPid: 4242,
      verb: 'run start',
    },
  ])
})

test('an orchestrator store refusal skips database instrumentation to name the writing caller', async () => {
  const error = Object.assign(new Error('database is locked'), {
    code: 'SQLITE_BUSY',
    errno: 5,
  })
  error.stack =
    'SQLiteError: database is locked\n' +
    '    at run (unknown)\n' +
    '    at #runNoArgs (bun:sqlite:163:25)\n' +
    `    at <anonymous> (${resolve(import.meta.dir, '../database/slow-statements.ts')}:78:28)\n` +
    `    at businessWrite (${resolve(import.meta.dir, '../run/run.ts')}:25:53)`

  await lockedStoreMessage(error, {
    argv: ['run', 'start'],
    inspect: async () => ({
      supported: true,
      classification: 'held',
      holderPid: 4343,
      sampleCount: 5,
      samples: [4343, 4343, 4343, 4343, 4343],
    }),
    commandOf: () => '/opt/bun /opt/orchestrator/src/cli/orch.ts run start',
  })

  expect(
    readStoreLockRefusalsSince('1970-01-01T00:00:00.000Z').filter(
      (entry) => entry.holderPid === 4343,
    ),
  ).toEqual([
    {
      at: expect.any(String),
      caller: 'orchestrator/src/run/run.ts:25',
      code: 'SQLITE_BUSY',
      errno: 5,
      store: expect.any(String),
      holderCommand: 'bun orch.ts',
      holderUnavailable: null,
      holderPid: 4343,
      verb: 'run start',
    },
  ])
})

test('store-free setup invocations reach the executable entry without creating or mutating a store', async () => {
  const absent = join(dir, 'setup-facts-absent.db')
  const existing = join(dir, 'setup-facts-existing.db')
  writeFileSync(existing, 'unchanged fixture')
  const enter = async (_argv: string[], storeFree: boolean) => {
    if (!storeFree) {
      writeFileSync(absent, 'created')
      writeFileSync(existing, 'mutated')
    }
    return 0
  }

  try {
    for (const argv of [
      ['setup', 'facts', '--json'],
      ['setup', 'plan', '--json'],
      ['setup', 'apply', '--yes'],
    ]) {
      expect(await runCliEntryForTest(argv, enter)).toBe(0)
    }
    expect(existsSync(absent)).toBe(false)
    expect(readFileSync(existing, 'utf8')).toBe('unchanged fixture')
  } finally {
    rmSync(absent, { force: true })
    rmSync(existing, { force: true })
  }
})

test('the session stamp skips the ask-server invocation so its broker declaration is the first store open', () => {
  // A stamp opens the store read-only first, and a handle opened read-only can never be written
  // through afterwards — so the ask-server invocation must not be stamped.
  expect(invocationSkipsSessionStamp(['ask-server'])).toBeTrue()
  // Every other invocation still stamps as before.
  expect(invocationSkipsSessionStamp(['board', 'list'])).toBeFalse()
  expect(invocationSkipsSessionStamp(['ask', '--json'])).toBeFalse()
})

test('session status is read-only lifecycle observation and skips the session stamp', () => {
  expect(invocationSkipsSessionStamp(['session', 'status', '--json'])).toBeTrue()
  expect(invocationSkipsSessionStamp(['session', 'close-out', '--dry-run'])).toBeFalse()
})

test('the root preAction leaves an installed override alone unless its own argv carries flags', async () => {
  const code = 'pull-request.triage-incomplete'
  installResolvedOverrideRequest({
    code,
    reason: 'from the dispatcher',
    type: 'bypass',
    rulingId: null,
  })
  try {
    expect(await run(['load', '--since', '1h', '--json'])).not.toBe(2)
    expect(overrideRequestType(code)).toBe('bypass')
    expect(
      await run(['--override', 'dispatch.unbound-run', '--reason', 'own', 'load', '--since', '1h']),
    ).not.toBe(2)
    expect(overrideRequestType(code)).toBeNull()
    expect(overrideRequestType('dispatch.unbound-run')).toBe('bypass')
  } finally {
    installOverrideRequest(null)
  }
})

test.each([
  '--keep-tree',
  '--keep-tree=4',
  '--keep-tree-reason',
  '--keep-tree-reason=inspection',
  '--keep-tree-unknown',
])(
  'run start refuses %s as unknown and gives the reopening remedy only for a removed hold option',
  async (flag) => {
    const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      expect(
        await run(['do', 'implement', flag], {
          ownerPath: ['do'],
          publicPath: ['run', 'start'],
        }),
      ).toBe(2)
      const output = stderr.mock.calls.map(([message]) => String(message)).join('')
      expect(output).toContain(`unknown option '${flag}'`)
      const remedy = `${PLATFORM_SLUG} tree open <run>`
      if (flag === '--keep-tree-unknown') expect(output).not.toContain(remedy)
      else expect(output).toContain(remedy)
    } finally {
      stderr.mockRestore()
    }
  },
)
