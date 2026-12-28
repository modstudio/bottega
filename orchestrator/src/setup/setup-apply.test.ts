import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { MCP_SERVER_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import { readMachineValue, readMachineValueWithSource } from '../../../shared/machine-config.ts'
import { STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import { currentRecordWriteDecision } from '../record/record-write-authority.ts'
import {
  applySetupActions as applySetupActionsWithService,
  type SetupAgentService,
  type SetupEnvironmentService,
  type SetupProjectService,
  setupResultsRequireAttention,
} from './setup-apply.ts'
import {
  migrateProcessEnvironment,
  setupEnvironmentService,
  withMigratedProcessEnvironment,
} from './setup-environment-runtime.ts'
import { readSetupMachineLevel, type SetupFacts } from './setup-facts.ts'
import type { SetupCommandResult } from './setup-mcp.ts'
import { LEGACY_MCP_TOOL_PREFIX } from './setup-mcp-config.ts'
import { plannedKeystoreAction, type SetupAction } from './setup-planner.ts'
import { INFERRED_RECIPE_PATH } from './setup-toolchain.ts'

const FRONT_DOOR = join('/', 'bin', PLATFORM_SLUG)
const legacyRecordApiUrl = ['ORCH', 'RECORD', 'API', 'URL'].join('_')

const applySetupActions = (
  actions: SetupAction[],
  service: SetupProjectService,
  runner?: Parameters<typeof applySetupActionsWithService>[3],
  environment: SetupEnvironmentService = {
    recordSessionPresent: () => false,
    migrateEnvironment: async () => ({ status: 'unchanged', message: null }),
  },
  agents?: SetupAgentService,
) => applySetupActionsWithService(actions, service, environment, runner, undefined, agents)

const action = (name: string): SetupAction => ({
  kind: 'add',
  name,
  path: `/repos/${name}`,
  stack: null,
  settings: {},
  settingsDiff: {},
})

const commandResult = (exitCode: number, stderr = ''): SetupCommandResult => ({
  exitCode,
  stdout: '',
  stderr,
  timedOut: false,
  error: null,
})

const temporary: string[] = []
const originalConfigHome = process.env.BOTTEGA_CONFIG_HOME
afterEach(() => {
  if (originalConfigHome === undefined) delete process.env.BOTTEGA_CONFIG_HOME
  else process.env.BOTTEGA_CONFIG_HOME = originalConfigHome
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

test('applies the machine level through the runtime environment adapter', async () => {
  const configHome = mkdtempSync(join(tmpdir(), 'setup-level-'))
  temporary.push(configHome)
  process.env.BOTTEGA_CONFIG_HOME = configHome

  const results = await applySetupActions(
    [{ kind: 'set-machine-level', from: null, to: 'record' }],
    { add: async () => {}, fillAbsent: async () => {} },
    undefined,
    setupEnvironmentService,
  )

  expect(results[0]?.status).toBe('applied')
  expect(readSetupMachineLevel()).toBe('record')
})

test('dispatches gh sign-in through the secret stdin runner', async () => {
  const commandArgv: string[][] = []
  let loginArgv: readonly string[] = []
  const results = await applySetupActionsWithService(
    [{ kind: 'gh-sign-in', bin: '/bin/gh' }],
    { add: async () => {}, fillAbsent: async () => {} },
    {
      recordSessionPresent: () => false,
      migrateEnvironment: async () => ({ status: 'unchanged', message: null }),
    },
    (argv) => {
      commandArgv.push(argv)
      return argv.includes('status')
        ? commandResult(
            1,
            'You are not logged into any GitHub hosts. To log in, run: gh auth login',
          )
        : commandResult(0)
    },
    undefined,
    undefined,
    async (_name, argv) => {
      loginArgv = argv
      return { exitCode: 0, stdout: '', stderr: '' }
    },
  )

  expect(results).toEqual([
    { kind: 'gh-sign-in', bin: '/bin/gh', status: 'applied', message: null },
  ])
  expect(loginArgv).toEqual([
    '/bin/gh',
    'auth',
    'login',
    '--hostname',
    'github.com',
    '--with-token',
  ])
  expect(commandArgv).toEqual([
    ['/bin/gh', 'auth', 'status', '--hostname', 'github.com'],
    ['/bin/gh', 'auth', 'setup-git'],
  ])
})

test('a failed clone removes its new target and an existing target is never touched', async () => {
  const root = mkdtempSync(join(tmpdir(), 'setup-clone-'))
  temporary.push(root)
  const target = join(root, 'alpha')
  const hosted = {
    spaceName: 'Team',
    name: 'alpha',
    repository: 'acme/alpha',
    path: target,
    existingTarget: false,
    alreadyLocal: false,
    missingCheckoutMessage: 'alpha is missing',
  }
  const clone: SetupAction = {
    kind: 'clone-project',
    bin: '/bin/gh',
    project: hosted,
    path: target,
  }
  const service = {
    add: async () => {},
    fillAbsent: async () => {},
    adoptClonedCheckout: async () => {},
  }
  const failed = await applySetupActions([clone], service, (argv) => {
    expect(argv).toEqual(['/bin/gh', 'repo', 'clone', 'acme/alpha', target])
    mkdirSync(target)
    return commandResult(1, 'clone rejected')
  })
  expect(failed[0]).toMatchObject({ status: 'refused' })
  expect(failed[0]?.message).toContain('clone rejected')
  expect(existsSync(target)).toBe(false)

  mkdirSync(target)
  let runs = 0
  const existing = await applySetupActions([clone], service, () => {
    runs++
    return commandResult(0)
  })
  expect(existing[0]).toMatchObject({ status: 'unchanged' })
  expect(existing[0]?.message).toBe(
    `${target} already exists; the directory was left untouched; register it with: ${PLATFORM_SLUG} project add ${target} --name alpha`,
  )
  expect(runs).toBe(0)
  expect(existsSync(target)).toBe(true)
})

test('a cloned project is registered through the hosted adoption service', async () => {
  const root = mkdtempSync(join(tmpdir(), 'setup-clone-register-'))
  temporary.push(root)
  const target = join(root, 'alpha')
  const hosted = {
    spaceName: 'Team',
    name: 'alpha',
    repository: 'acme/alpha',
    path: target,
    existingTarget: false,
    alreadyLocal: false,
    missingCheckoutMessage: 'alpha is missing',
  }
  const adopted: unknown[] = []
  const results = await applySetupActions(
    [{ kind: 'clone-project', bin: '/bin/gh', project: hosted, path: target }],
    {
      add: async () => {},
      fillAbsent: async () => {},
      adoptClonedCheckout: async (...input) => adopted.push(input),
    },
    () => {
      mkdirSync(target)
      return commandResult(0)
    },
  )
  expect(results[0]?.status).toBe('applied')
  expect(adopted).toEqual([['alpha', target]])
})

test('refuses a machine level action when its environment writer is unavailable', async () => {
  const results = await applySetupActions(
    [{ kind: 'set-machine-level', from: null, to: 'record' }],
    { add: async () => {}, fillAbsent: async () => {} },
  )

  expect(results[0]?.status).toBe('refused')
  expect(results[0]?.message).toBe('machine-level writer is unavailable')
})

test('applies global use through the runtime environment adapter without changing machine level', async () => {
  const configHome = mkdtempSync(join(tmpdir(), 'setup-global-use-'))
  temporary.push(configHome)
  process.env.BOTTEGA_CONFIG_HOME = configHome

  const results = await applySetupActions(
    [{ kind: 'set-global-use', from: null, to: 'off' }],
    { add: async () => {}, fillAbsent: async () => {} },
    undefined,
    setupEnvironmentService,
  )

  expect(results[0]?.status).toBe('applied')
  expect(readMachineValue('machine.global_use')).toBe('off')
  expect(readSetupMachineLevel()).toBeNull()
})

test('refuses a global-use action when its environment writer is unavailable', async () => {
  const results = await applySetupActions([{ kind: 'set-global-use', from: null, to: 'off' }], {
    add: async () => {},
    fillAbsent: async () => {},
  })

  expect(results[0]?.status).toBe('refused')
  expect(results[0]?.message).toBe('global-use writer is unavailable')
})

test('reports agent registration results per row and preserves the add remedy', async () => {
  const agents: SetupAgentService = {
    add: (name) => {
      if (name === 'broken')
        throw new Error(`set a base URL with ${PLATFORM_SLUG} agent set broken`)
    },
    probe: async () => ({ ok: true }),
  }
  const projectService = { add: async () => {}, fillAbsent: async () => {} }
  const success = await applySetupActions(
    [
      {
        kind: 'register-agents',
        agents: [{ name: 'ready', mutation: { harness: 'codex' } }],
        spaceSlug: 'team',
      },
    ],
    projectService,
    undefined,
    undefined,
    agents,
  )
  const failure = await applySetupActions(
    [
      {
        kind: 'register-agents',
        agents: [{ name: 'broken', mutation: { harness: 'codex' } }],
        spaceSlug: 'team',
      },
    ],
    projectService,
    undefined,
    undefined,
    agents,
  )

  expect(success[0]).toMatchObject({ status: 'applied', message: 'ready: registered' })
  expect(failure[0]?.status).toBe('follow-up')
  expect(failure[0]?.message).toBe(
    `broken: failed; fix: set a base URL with ${PLATFORM_SLUG} agent set broken`,
  )
  expect(failure[0]?.message).not.toContain('agent share')
})

test('applies declared disablements through the agent service', async () => {
  const disabled: Array<{ name: string; reason: string }> = []
  const agents: SetupAgentService = {
    add: () => {},
    disable: (name, reason) => disabled.push({ name, reason }),
    probe: async () => ({ ok: true }),
  }
  const results = await applySetupActions(
    [
      {
        kind: 'disable-agents',
        agents: [{ name: 'grok', reason: 'subscription ended' }],
      },
    ],
    { add: async () => {}, fillAbsent: async () => {} },
    undefined,
    undefined,
    agents,
  )

  expect(disabled).toEqual([{ name: 'grok', reason: 'subscription ended' }])
  expect(results[0]).toMatchObject({ status: 'applied', message: 'grok: disabled' })
})

test('reports passing and failing probes without refusing setup', async () => {
  const agents: SetupAgentService = {
    add: () => {},
    probe: async (name) =>
      name === 'passing' ? { ok: true } : { ok: false, refusal: 'connection refused' },
  }
  const results = await applySetupActions(
    [{ kind: 'probe-agents', names: ['passing', 'failing'], projectPath: '/project' }],
    { add: async () => {}, fillAbsent: async () => {} },
    undefined,
    undefined,
    agents,
  )

  expect(results[0]?.status).toBe('applied')
  expect(results[0]?.message).toContain('passing: passed')
  expect(results[0]?.message).toContain(
    `failing: failed (connection refused); fix: from /project, run ${PLATFORM_SLUG} agent probe failing`,
  )
})

test('applies the file keystore choice and a repeated setup plans no change', async () => {
  const configHome = mkdtempSync(join(tmpdir(), 'setup-keystore-'))
  temporary.push(configHome)
  process.env.BOTTEGA_CONFIG_HOME = configHome

  const results = await applySetupActions(
    [{ kind: 'set-keystore', from: 'keychain', to: 'file' }],
    { add: async () => {}, fillAbsent: async () => {} },
    undefined,
    setupEnvironmentService,
  )

  expect(results[0]?.status).toBe('applied')
  expect(results[0]?.message).toContain('file keystore chosen because no usable keychain was found')
  expect(results[0]?.message).toContain(
    `${PLATFORM_SLUG} machine config machine init --space <slug>`,
  )
  expect(readMachineValue('machine.keystore')).toBe('file')
  expect(
    plannedKeystoreAction({
      os: { platform: 'linux', arch: 'x64', wsl: false },
      keystore: {
        ...readMachineValueWithSource('machine.keystore'),
        keychainUsable: false,
      },
    } as SetupFacts),
  ).toBeNull()
})

test('writes an inferred recipe before filling its absent register pointer and never overwrites', async () => {
  const path = mkdtempSync(join(tmpdir(), 'setup-apply-'))
  temporary.push(path)
  const candidate: SetupAction = {
    kind: 'set',
    currentName: 'project',
    path,
    fill: { settings: { worktree: { recipePath: INFERRED_RECIPE_PATH } } },
    settingsDiff: {},
    recipeFile: { path: INFERRED_RECIPE_PATH, content: '{"worktree":{"create":[]}}\n' },
  }
  let filled = false
  const service = {
    add: async () => {},
    fillAbsent: async () => {
      expect(existsSync(join(path, INFERRED_RECIPE_PATH))).toBe(true)
      filled = true
    },
  }
  expect((await applySetupActions([candidate], service))[0]?.status).toBe('applied')
  expect(filled).toBe(true)
  expect(readFileSync(join(path, INFERRED_RECIPE_PATH), 'utf8')).toContain('create')

  writeFileSync(join(path, INFERRED_RECIPE_PATH), 'owned by user')
  const repeated = await applySetupActions([candidate], service)
  expect(repeated[0]?.status).toBe('refused')
  expect(readFileSync(join(path, INFERRED_RECIPE_PATH), 'utf8')).toBe('owned by user')
})

test('removes the recipe it created when the register fill is refused', async () => {
  const path = mkdtempSync(join(tmpdir(), 'setup-apply-refused-'))
  temporary.push(path)
  const candidate: SetupAction = {
    kind: 'set',
    currentName: 'project',
    path,
    fill: { settings: { worktree: { recipePath: INFERRED_RECIPE_PATH } } },
    settingsDiff: {},
    recipeFile: { path: INFERRED_RECIPE_PATH, content: '{"worktree":{"create":[]}}\n' },
  }
  const results = await applySetupActions([candidate], {
    add: async () => {},
    fillAbsent: async () => {
      throw new Error('recipePath is no longer absent')
    },
  })
  expect(results[0]?.status).toBe('refused')
  expect(results[0]?.message).toContain('recipePath is no longer absent')
  expect(existsSync(join(path, INFERRED_RECIPE_PATH))).toBe(false)
})

test('removes the recipe it created when project registration is refused', async () => {
  const path = mkdtempSync(join(tmpdir(), 'setup-apply-add-refused-'))
  temporary.push(path)
  const candidate: SetupAction = {
    kind: 'add',
    name: 'project',
    path,
    stack: 'node',
    settings: { worktree: { recipePath: INFERRED_RECIPE_PATH } },
    settingsDiff: {},
    recipeFile: { path: INFERRED_RECIPE_PATH, content: '{"worktree":{"create":[]}}\n' },
  }
  const results = await applySetupActions([candidate], {
    add: async () => {
      expect(existsSync(join(path, INFERRED_RECIPE_PATH))).toBe(true)
      throw new Error('project registration refused')
    },
    fillAbsent: async () => {},
  })
  expect(results[0]?.status).toBe('refused')
  expect(results[0]?.message).toContain('project registration refused')
  expect(existsSync(join(path, INFERRED_RECIPE_PATH))).toBe(false)
})

test('keeps a replacement when registration is refused after another writer replaced the recipe', async () => {
  const path = mkdtempSync(join(tmpdir(), 'setup-apply-replaced-'))
  temporary.push(path)
  const recipePath = join(path, INFERRED_RECIPE_PATH)
  const candidate: SetupAction = {
    kind: 'set',
    currentName: 'project',
    path,
    fill: { settings: { worktree: { recipePath: INFERRED_RECIPE_PATH } } },
    settingsDiff: {},
    recipeFile: { path: INFERRED_RECIPE_PATH, content: 'created by setup' },
  }
  const results = await applySetupActions([candidate], {
    add: async () => {},
    fillAbsent: async () => {
      unlinkSync(recipePath)
      writeFileSync(recipePath, 'replacement')
      throw new Error('registration refused')
    },
  })
  expect(results[0]?.status).toBe('refused')
  expect(results[0]?.message).toContain('identity or content changed')
  expect(readFileSync(recipePath, 'utf8')).toBe('replacement')
})

test('keeps the recipe when a hosted failure follows the committed local fill', async () => {
  const path = mkdtempSync(join(tmpdir(), 'setup-apply-hosted-'))
  temporary.push(path)
  const candidate: SetupAction = {
    kind: 'set',
    currentName: 'project',
    path,
    fill: { settings: { worktree: { recipePath: INFERRED_RECIPE_PATH } } },
    settingsDiff: {},
    recipeFile: { path: INFERRED_RECIPE_PATH, content: 'created by setup' },
  }
  let locallyCommitted = false
  const results = await applySetupActions([candidate], {
    add: async () => {},
    fillAbsent: async () => {
      locallyCommitted = true
      throw new Error('hosted write failed')
    },
    currentRecipePath: () => (locallyCommitted ? INFERRED_RECIPE_PATH : null),
  })
  expect(results[0]?.status).toBe('refused')
  expect(results[0]?.message).toContain('committed locally')
  expect(readFileSync(join(path, INFERRED_RECIPE_PATH), 'utf8')).toBe('created by setup')
})

test('refuses a symlinked recipe directory and writes nothing outside the repository', async () => {
  const path = mkdtempSync(join(tmpdir(), 'setup-apply-symlink-'))
  const outside = mkdtempSync(join(tmpdir(), 'setup-apply-outside-'))
  temporary.push(path, outside)
  symlinkSync(outside, join(path, dirname(INFERRED_RECIPE_PATH)))
  const candidate: SetupAction = {
    kind: 'set',
    currentName: 'project',
    path,
    fill: { settings: { worktree: { recipePath: INFERRED_RECIPE_PATH } } },
    settingsDiff: {},
    recipeFile: { path: INFERRED_RECIPE_PATH, content: '{"worktree":{"create":[]}}\n' },
  }
  let filled = false
  const results = await applySetupActions([candidate], {
    add: async () => {},
    fillAbsent: async () => {
      filled = true
    },
  })
  expect(results[0]?.status).toBe('refused')
  expect(results[0]?.message).toContain('symbolic link')
  expect(filled).toBe(false)
  expect(existsSync(join(outside, 'worktree-recipe.jsonc'))).toBe(false)
})

test('continues after a refused action', async () => {
  const attempted: string[] = []
  const results = await applySetupActions([action('one'), action('two'), action('three')], {
    add: async (candidate) => {
      attempted.push(candidate.name)
      if (candidate.name === 'two') throw new Error('service refused two')
    },
    fillAbsent: async () => {},
  })
  expect(attempted).toEqual(['one', 'two', 'three'])
  expect(results.map((result) => result.status)).toEqual(['applied', 'refused', 'applied'])
  expect(results[1]?.message).toBe('service refused two')
})

test.each(['add', 'set'] as const)(
  'a refused environment migration skips a dependent %s but applies independent actions',
  async (kind) => {
    const attempted: string[] = []
    const service: SetupProjectService = {
      add: async (candidate: { name: string }) => {
        attempted.push(candidate.name)
      },
      fillAbsent: async (candidate) => {
        attempted.push(candidate.name)
      },
    }
    const environment: SetupEnvironmentService = {
      recordSessionPresent: () => false,
      migrateEnvironment: async () => {
        attempted.push('environment')
        return { status: 'applied', message: 'migrated' }
      },
    }
    const dependent: SetupAction =
      kind === 'add'
        ? action('project')
        : {
            kind: 'set',
            currentName: 'project',
            path: '/repos/project',
            fill: { settings: {} },
            settingsDiff: {},
          }
    const results = await applySetupActions(
      [{ kind: 'migrate-environment' }, dependent],
      service,
      undefined,
      environment,
    )
    expect(attempted).toEqual(['environment', 'project'])
    expect(results.map(({ status }) => status)).toEqual(['applied', 'applied'])

    attempted.length = 0
    environment.migrateEnvironment = async () => {
      attempted.push('environment')
      throw new Error('environment refused')
    }
    const independent: SetupAction = {
      kind: 'mcp-unchanged',
      harness: 'codex',
      bin: '/bin/codex',
      server: { name: MCP_SERVER_NAME, command: FRONT_DOOR, args: ['mcp'] },
    }
    const refused = await applySetupActions(
      [{ kind: 'migrate-environment' }, dependent, independent],
      service,
      undefined,
      environment,
    )
    expect(attempted).toEqual(['environment'])
    expect(refused.map(({ status }) => status)).toEqual(['refused', 'not-attempted', 'unchanged'])
    expect(refused[1]?.message).toBe(
      'not attempted: requires Migrate operator environment names, which was refused',
    )
  },
)

test('renames the injected process environment before the hosted record-write gate', async () => {
  const database = new Database(':memory:')
  database.exec(
    "CREATE TABLE record_install_binding (id INTEGER PRIMARY KEY, bound_at TEXT NOT NULL); INSERT INTO record_install_binding VALUES (1, '2026-10-23T00:00:00.000Z')",
  )
  const environment: Record<string, string | undefined> = {
    [legacyRecordApiUrl]: 'https://record.example.test',
    [STATE_HOME_ENV]: process.env[STATE_HOME_ENV],
  }
  const results = await applySetupActions(
    [{ kind: 'migrate-environment' }],
    { add: async () => {}, fillAbsent: async () => {} },
    undefined,
    {
      recordSessionPresent: () => false,
      migrateEnvironment: async () => {
        const renamed = migrateProcessEnvironment(environment)
        const decision = currentRecordWriteDecision(database, environment)
        if (decision.verdict === 'refused') {
          throw new Error(decision.refusal)
        }
        return { status: 'applied', message: `${renamed} environment name renamed in-process` }
      },
    },
  )
  database.close()

  expect(results).toEqual([
    {
      kind: 'migrate-environment',
      status: 'applied',
      message: '1 environment name renamed in-process',
    },
  ])
  expect(environment).toEqual({
    BOTTEGA_RECORD_API_URL: 'https://record.example.test',
    [STATE_HOME_ENV]: process.env[STATE_HOME_ENV],
  })
})

test('refuses conflicting running-process names before changing either one or exposing values', () => {
  const environment = {
    [legacyRecordApiUrl]: 'legacy-secret',
    BOTTEGA_RECORD_API_URL: 'replacement-secret',
  }

  expect(() => migrateProcessEnvironment(environment)).toThrow(
    `${legacyRecordApiUrl} and BOTTEGA_RECORD_API_URL have different values`,
  )
  try {
    migrateProcessEnvironment(environment)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    expect(message).not.toContain('legacy-secret')
    expect(message).not.toContain('replacement-secret')
  }
  expect(environment).toEqual({
    [legacyRecordApiUrl]: 'legacy-secret',
    BOTTEGA_RECORD_API_URL: 'replacement-secret',
  })
})

test('restores the injected process environment when a later migration step refuses', async () => {
  const environment: Record<string, string | undefined> = {
    [legacyRecordApiUrl]: 'legacy-secret',
    UNRELATED: 'preserved',
  }

  await expect(
    withMigratedProcessEnvironment(environment, async () => {
      expect(environment).toEqual({
        BOTTEGA_RECORD_API_URL: 'legacy-secret',
        UNRELATED: 'preserved',
      })
      environment.ADDED_LATER = 'removed'
      throw new Error('file plan refused')
    }),
  ).rejects.toThrow('file plan refused')

  expect(environment).toEqual({
    [legacyRecordApiUrl]: 'legacy-secret',
    UNRELATED: 'preserved',
  })
})

test('reports an applied environment migration requiring operator follow-up distinctly', async () => {
  const results = await applySetupActions(
    [{ kind: 'migrate-environment' }, action('project')],
    { add: async () => {}, fillAbsent: async () => {} },
    undefined,
    {
      recordSessionPresent: () => false,
      migrateEnvironment: async () => ({
        status: 'follow-up',
        message: 'applied, follow-up required: reload the service',
      }),
    },
  )

  expect(results.map(({ status }) => status)).toEqual(['follow-up', 'applied'])
  expect(results[0]?.message).toBe('applied, follow-up required: reload the service')
  expect(setupResultsRequireAttention(results)).toBe(true)
})

test('does not require attention when environment migration waits for sign-in', async () => {
  const results = await applySetupActions(
    [{ kind: 'migrate-environment' }],
    { add: async () => {}, fillAbsent: async () => {} },
    undefined,
    {
      recordSessionPresent: () => false,
      migrateEnvironment: async () => ({
        status: 'follow-up',
        message: 'not signed in: record secrets and user settings wait for sign-in',
        condition: 'waiting-for-sign-in',
      }),
    },
  )

  expect(setupResultsRequireAttention(results)).toBe(false)
})

test('SSH publication waiting for sign-in does not require attention or make a network call', async () => {
  let publishCalls = 0
  const results = await applySetupActions(
    [{ kind: 'publish-ssh-host' }],
    { add: async () => {}, fillAbsent: async () => {} },
    undefined,
    {
      recordSessionPresent: () => false,
      migrateEnvironment: async () => ({ status: 'unchanged', message: null }),
      publishSshHost: async (retryCommand, sessionPresent) => {
        publishCalls += 1
        expect(retryCommand).toBe(`${PLATFORM_SLUG} machine setup apply`)
        expect(sessionPresent).toBe(false)
        return {
          status: 'waiting-for-sign-in',
          message: 'SSH host publish waits for record sign-in',
        }
      },
    },
  )

  expect(publishCalls).toBe(0)
  expect(results[0]).toMatchObject({
    status: 'follow-up',
    condition: 'waiting-for-sign-in',
  })
  expect(setupResultsRequireAttention(results)).toBe(false)
})

test('SSH publication reports dropped unverified logins and other skips require attention', async () => {
  const service = { add: async () => {}, fillAbsent: async () => {} }
  const environment = (outcome: {
    status: 'published' | 'skipped'
    message: string
  }): SetupEnvironmentService => ({
    recordSessionPresent: () => true,
    migrateEnvironment: async () => ({ status: 'unchanged', message: null }),
    publishSshHost: async () => outcome,
  })
  const published = await applySetupActions(
    [{ kind: 'publish-ssh-host' }],
    service,
    undefined,
    environment({
      status: 'published',
      message: 'SSH host machine-new: published; unverified logins were dropped',
    }),
  )
  expect(published[0]).toMatchObject({
    status: 'applied',
    message: 'SSH host machine-new: published; unverified logins were dropped',
  })

  const skipped = await applySetupActions(
    [{ kind: 'publish-ssh-host' }],
    service,
    undefined,
    environment({ status: 'skipped', message: 'SSH host publish skipped: trust log unverified' }),
  )
  expect(skipped[0]).toMatchObject({ status: 'follow-up' })
  expect(setupResultsRequireAttention(skipped)).toBe(true)
})

test('applies an MCP configuration migration once and then reports unchanged', async () => {
  const root = mkdtempSync(join(tmpdir(), 'setup-mcp-config-'))
  const path = join(root, '.claude.json')
  const sentinel = 'credential-must-not-leak'
  const planned = `{"permissions":{"allow":["${LEGACY_MCP_TOOL_PREFIX}get_doc"]}}\n`
  const current = `{"credential":"${sentinel}","mcpServers":{"orch":{"command":"/legacy/orch","args":["mcp"]}},"permissions":{"allow":["${LEGACY_MCP_TOOL_PREFIX}list_projects"]}}\n`
  writeFileSync(path, current)
  const migration: SetupAction = {
    kind: 'migrate-mcp-config',
    path,
    summary: {
      serverKeysRenamed: [],
      toolPrefixKeysRewritten: 0,
      toolPrefixValuesRewritten: 1,
    },
  }
  const service = { add: async () => {}, fillAbsent: async () => {} }
  expect(current).not.toBe(planned)
  expect(JSON.stringify(migration)).not.toContain(sentinel)
  expect((await applySetupActions([migration], service))[0]?.status).toBe('applied')
  expect(readFileSync(path, 'utf8')).toContain('mcp__bottega__list_projects')
  expect(readFileSync(path, 'utf8')).toContain('"orch"')
  const repeated = await applySetupActions([migration], service)
  expect(repeated[0]?.status).toBe('unchanged')
  expect(JSON.stringify(repeated)).not.toContain(sentinel)
})

test('adds an MCP registration and verifies the read-back', async () => {
  const calls: string[][] = []
  let reads = 0
  const registration: SetupAction = {
    kind: 'register-mcp',
    harness: 'codex',
    bin: '/bin/codex',
    server: { name: MCP_SERVER_NAME, command: FRONT_DOOR, args: ['mcp'] },
    replace: false,
  }
  const results = await applySetupActions(
    [registration],
    { add: async () => {}, fillAbsent: async () => {} },
    (argv) => {
      calls.push(argv)
      return {
        stdout: argv.includes('get')
          ? ++reads === 1
            ? ''
            : JSON.stringify({
                transport: { type: 'stdio', command: FRONT_DOOR, args: ['mcp'] },
              })
          : 'added',
        stderr:
          argv.includes('get') && reads === 1
            ? `Error: No MCP server named '${MCP_SERVER_NAME}' found.`
            : '',
        exitCode: argv.includes('get') && reads === 1 ? 1 : 0,
        timedOut: false,
        error: null,
      }
    },
  )
  expect(calls.map((argv) => argv.slice(1, 3))).toEqual([
    ['mcp', 'get'],
    ['mcp', 'add'],
    ['mcp', 'get'],
  ])
  expect(results[0]?.status).toBe('applied')
})

test('refuses a registration that became different before add and does not add', async () => {
  const registration: SetupAction = {
    kind: 'register-mcp',
    harness: 'codex',
    bin: '/bin/codex',
    server: { name: MCP_SERVER_NAME, command: FRONT_DOOR, args: ['mcp'] },
    replace: false,
  }
  const results = await applySetupActions(
    [registration, action('later')],
    { add: async () => {}, fillAbsent: async () => {} },
    (argv) => ({
      exitCode: 0,
      stdout: argv.includes('get')
        ? JSON.stringify({ transport: { type: 'stdio', command: '/wrong', args: [] } })
        : 'added',
      stderr: '',
      timedOut: false,
      error: null,
    }),
  )
  expect(results.map((result) => result.status)).toEqual(['refused', 'applied'])
  expect(results[0]?.message).toContain('changed before add')
  expect(results[0]?.message).toContain('/wrong')
})

test('replaces a Claude MCP registration by removing, adding, then reading back', async () => {
  const calls: string[][] = []
  const results = await applySetupActions(
    [
      {
        kind: 'register-mcp',
        harness: 'claude',
        bin: '/bin/claude',
        server: {
          name: MCP_SERVER_NAME,
          command: FRONT_DOOR,
          args: ['mcp'],
        },
        replace: true,
      },
    ],
    { add: async () => {}, fillAbsent: async () => {} },
    (argv) => {
      calls.push(argv)
      return {
        exitCode: 0,
        stdout: argv.includes('get') ? `Command: ${FRONT_DOOR}\nArgs: mcp\n` : 'ok',
        stderr: '',
        timedOut: false,
        error: null,
      }
    },
  )
  expect(calls.map((argv) => argv.slice(1, 3))).toEqual([
    ['mcp', 'remove'],
    ['mcp', 'add'],
    ['mcp', 'get'],
  ])
  expect(results[0]?.status).toBe('applied')
})

test('migrates a legacy Codex registration by removing the alias before adding the new name', async () => {
  const calls: string[][] = []
  const results = await applySetupActions(
    [
      {
        kind: 'register-mcp',
        harness: 'codex',
        bin: '/bin/codex',
        server: {
          name: MCP_SERVER_NAME,
          command: `/usr/local/${MCP_SERVER_NAME}`,
          args: ['mcp'],
        },
        replace: true,
        legacyName: 'orch',
      },
    ],
    { add: async () => {}, fillAbsent: async () => {} },
    (argv) => {
      calls.push(argv)
      return {
        exitCode: 0,
        stdout: argv.includes('get')
          ? JSON.stringify({
              transport: { command: `/usr/local/${MCP_SERVER_NAME}`, args: ['mcp'] },
            })
          : 'ok',
        stderr: '',
        timedOut: false,
        error: null,
      }
    },
  )
  expect(calls.map((argv) => argv.slice(1, 3))).toEqual([
    ['mcp', 'remove'],
    ['mcp', 'add'],
    ['mcp', 'get'],
  ])
  expect(calls[0]).toContain('orch')
  expect(calls[1]).toContain(MCP_SERVER_NAME)
  expect(results[0]?.status).toBe('applied')
})

test('refuses a Claude replacement after a failed remove without attempting add', async () => {
  const calls: string[][] = []
  const results = await applySetupActions(
    [
      {
        kind: 'register-mcp',
        harness: 'claude',
        bin: '/bin/claude',
        server: { name: MCP_SERVER_NAME, command: FRONT_DOOR, args: ['mcp'] },
        replace: true,
      },
    ],
    { add: async () => {}, fillAbsent: async () => {} },
    (argv) => {
      calls.push(argv)
      return {
        exitCode: 1,
        stdout: '',
        stderr: 'remove failed',
        timedOut: false,
        error: null,
      }
    },
  )
  expect(calls.map((argv) => argv.slice(1, 3))).toEqual([['mcp', 'remove']])
  expect(results[0]?.status).toBe('refused')
  expect(results[0]?.message).toContain('claude refused')
  expect(results[0]?.message).toContain('exit code 1')
})

test.each(['codex', 'grok'] as const)(
  '%s replacement adds once without removing before read-back',
  async (harness) => {
    const calls: string[][] = []
    const results = await applySetupActions(
      [
        {
          kind: 'register-mcp',
          harness,
          bin: `/bin/${harness}`,
          server: { name: MCP_SERVER_NAME, command: FRONT_DOOR, args: ['mcp'] },
          replace: true,
        },
      ],
      { add: async () => {}, fillAbsent: async () => {} },
      (argv) => {
        calls.push(argv)
        const stdout = argv.includes('get')
          ? JSON.stringify({ transport: { type: 'stdio', command: FRONT_DOOR, args: ['mcp'] } })
          : argv.includes('list')
            ? JSON.stringify([{ name: MCP_SERVER_NAME, command: FRONT_DOOR, args: ['mcp'] }])
            : 'ok'
        return { exitCode: 0, stdout, stderr: '', timedOut: false, error: null }
      },
    )
    expect(calls.filter((argv) => argv.includes('add'))).toHaveLength(1)
    expect(calls.some((argv) => argv.includes('remove'))).toBe(false)
    expect(results[0]?.status).toBe('applied')
  },
)

test('reports unchanged when a registration appears with the desired value before add', async () => {
  const calls: string[][] = []
  const results = await applySetupActions(
    [
      {
        kind: 'register-mcp',
        harness: 'codex',
        bin: '/bin/codex',
        server: { name: MCP_SERVER_NAME, command: FRONT_DOOR, args: ['mcp'] },
        replace: false,
      },
    ],
    { add: async () => {}, fillAbsent: async () => {} },
    (argv) => {
      calls.push(argv)
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          transport: { type: 'stdio', command: FRONT_DOOR, args: ['mcp'] },
        }),
        stderr: '',
        timedOut: false,
        error: null,
      }
    },
  )
  expect(calls).toHaveLength(1)
  expect(calls[0]).toContain('get')
  expect(results[0]?.status).toBe('unchanged')
})

test('screens secret-shaped read-back and command output from refusal and apply JSON', async () => {
  const secret = 'API_TOKEN=sk-proj-do-not-render'
  let reads = 0
  const results = await applySetupActions(
    [
      {
        kind: 'register-mcp',
        harness: 'codex',
        bin: '/bin/codex',
        server: { name: MCP_SERVER_NAME, command: FRONT_DOOR, args: ['mcp'] },
        replace: false,
      },
    ],
    { add: async () => {}, fillAbsent: async () => {} },
    (argv) => {
      const isRead = argv.includes('get')
      if (isRead) reads++
      return {
        exitCode: isRead && reads === 1 ? 1 : 0,
        stdout:
          isRead && reads > 1
            ? JSON.stringify({
                transport: { type: 'stdio', command: '/wrong', args: [secret] },
              })
            : isRead
              ? ''
              : `added ${secret}`,
        stderr:
          isRead && reads === 1
            ? `Error: No MCP server named '${MCP_SERVER_NAME}' found.`
            : `also raw ${secret}`,
        timedOut: false,
        error: null,
      }
    },
  )
  const json = JSON.stringify(results)
  expect(results[0]?.status).toBe('refused')
  expect(json).toContain('did not verify')
  expect(json).not.toContain(secret)
  expect(json).toContain('[withheld: assignment]')
})
