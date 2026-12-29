import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { withRequestedSpace } from '../../../shared/command-space.ts'
import {
  type ConfigClient,
  ConfigClientError,
  type ConfigEntry,
} from '../../../shared/config-client.ts'
import { ConfigEntrySchema, MachineConfigFileEntrySchema } from '../../../shared/config-contract.ts'
import { CONFIG_HOME_ENV } from '../../../shared/config-directory.ts'
import {
  type ConfigHome,
  listMachineEntries,
  listResolvedMachineEntries,
  type MachineConfigFileEntry,
  type ResolvedMachineConfigEntry,
  readMachineFileValue,
  setMachineValue,
} from '../../../shared/machine-config.ts'
import {
  type ConfigReadResult,
  deleteConfigEntry,
  getConfigEntry,
  setConfigEntry,
} from '../config/machine-settings.ts'
import { RotationStoppedError } from '../config/rotation-finish.ts'
import {
  configDeleteCommand,
  parseConfigMigrationMapping,
  registerConfigValueCommands,
} from './config-values.ts'

const project = { id: 'project-id', spaceId: 'space-id', destinationSpaceId: 'space-id' }
const row = {
  id: 'row-id',
  path: 'fixture/url',
  variable: 'FIXTURE_URL',
  type: 'url' as const,
  mode: 'default',
  environment: 'local',
  scope: 'user' as const,
  projectId: 'project-id',
  reachSpaceIds: null,
  plainValue: 'https://example.test',
  dekId: null,
  hint: null,
  rowVersion: 1,
  updatedAt: new Date(0).toISOString(),
  ownerSpaceId: 'space-id',
}

function fixture() {
  const output: string[] = []
  const warnings: string[] = []
  const setInputs: unknown[] = []
  const settingInputs: unknown[] = []
  const deleteInputs: unknown[] = []
  const runSelections: unknown[] = []
  const runProjects: unknown[] = []
  const projectInputs: unknown[] = []
  const allCheckInputs: unknown[][] = []
  let refused = false
  const store = {
    setConfig: async (input: unknown) => {
      setInputs.push(input)
      return row
    },
    getConfigMetadata: async () => row,
    listConfig: async () => [row],
    deleteConfig: async (input: unknown) => void deleteInputs.push(input),
    runWithConfig: async (
      paths: unknown,
      selectedProject: unknown,
      _selectors: unknown,
      environment: Record<string, string | undefined>,
      run: (
        values: Record<string, string | undefined>,
        skippedVariables: readonly string[],
      ) => Promise<number>,
    ) => {
      runSelections.push(paths)
      runProjects.push(selectedProject)
      return run({ ...environment, FIXTURE_URL: 'https://example.test' }, [])
    },
    checkConfig: async () => [{ path: 'fixture/url', status: 'ok' as const }],
  }
  const ports = {
    store: () => store,
    checkAll: async (...input: [space?: string]) => {
      allCheckInputs.push(input)
      return {
        rows: [
          {
            id: 'checked-row',
            path: 'github/token',
            space: 'fixture',
            project: 'fixture',
            scope: 'user' as const,
            mode: 'default',
            environment: 'local',
            ownerPersonalSpace: false,
            status: 'ok' as const,
          },
        ],
        unreachable: [],
      }
    },
    migration: () => ({
      migrate: async () => ({
        items: [
          {
            legacyKey: 'LEGACY_TOKEN',
            destinationSpaceId: 'space-id',
            scope: 'user',
            projectId: null,
            targetPath: 'fixture/token',
            type: 'token',
            mode: 'default',
            environment: 'local',
            hint: 'fixt…cret',
            status: 'move' as const,
          },
        ],
        unreachableSpaces: [
          {
            spaceId: 'unreachable-space-id',
            slug: 'unreachable-space',
            reason: 'forbidden',
          },
        ],
        unusedMappings: ['UNUSED_TOKEN'],
        refusals: [],
        moved: 0,
        deleted: 0,
        skipped: 0,
        dryRun: true,
      }),
    }),
    project: async (input: unknown) => {
      projectInputs.push(input)
      return project
    },
    reach: async () => null,
    stdin: async () => 'https://example.test',
    stdinIsTTY: () => false,
    environment: { PATH: '/bin' } as Record<string, string | undefined>,
    run: async (_argv: readonly string[], env: Record<string, string | undefined>) => {
      expect(env).toEqual({ PATH: '/bin', FIXTURE_URL: 'https://example.test' })
      return 0
    },
    present: (value: string) => output.push(value),
    warn: (value: string) => warnings.push(value),
    readFile: async () => '{"LEGACY_TOKEN":{"path":"fixture/token","type":"token"}}',
    refuse: () => {
      refused = true
    },
    configClient: () => ({}) as never,
    deleteSetting: async (...args: unknown[]) => {
      settingInputs.push(['delete', ...args.slice(0, 3)])
      return { home: args[1] }
    },
    getSetting: async (
      key: string,
      requested: ConfigHome | undefined,
      _client?: ConfigClient,
      _environment?: Record<string, string | undefined>,
      _clientFactory?: () => ConfigClient,
      destination: { destinationSpaceId?: string } = {},
    ): Promise<ConfigReadResult> => {
      settingInputs.push(['get', key, requested, destination])
      return {
        key,
        value: 'setting-value',
        home: requested ?? 'machine',
        source: 'machine.toml',
      }
    },
    listMachineSettings: (): ResolvedMachineConfigEntry[] => [],
    listStoredMachineSettings: (): MachineConfigFileEntry[] => [],
    listSettings: async (): Promise<ConfigEntry[]> => [],
    setSetting: async (
      key: string,
      value: string,
      requested: ConfigHome | undefined,
      expected: number | null | undefined,
    ) => {
      const home = requested ?? 'machine'
      settingInputs.push(['set', key, value, requested, expected])
      if (home === 'machine') return { home, row: { key, value, scope: home } }
      return {
        home,
        row: {
          key,
          value,
          scope: home,
          environment: 'default',
          rowVersion: 1,
          updatedAt: new Date(0).toISOString(),
        },
      }
    },
    hasRecordSession: () => true,
  }
  return {
    output,
    warnings,
    ports,
    setInputs,
    settingInputs,
    deleteInputs,
    runSelections,
    runProjects,
    projectInputs,
    allCheckInputs,
    refused: () => refused,
  }
}

async function invoke(argv: string[], state: ReturnType<typeof fixture>) {
  const program = new Command().exitOverride().enablePositionalOptions()
  registerConfigValueCommands(program, state.ports as never)
  const separator = argv.indexOf('--')
  const spaceIndex = argv.indexOf('--space')
  const hasSpace = spaceIndex >= 0 && (separator < 0 || spaceIndex < separator)
  const args = hasSpace
    ? argv.filter((_, index) => index !== spaceIndex && index !== spaceIndex + 1)
    : argv
  await withRequestedSpace(hasSpace ? argv[spaceIndex + 1] : undefined, () =>
    program.parseAsync(['bun', PLATFORM_SLUG, ...args]),
  )
}

test('config set presents the save before a failed finish and warns without failing', async () => {
  const state = fixture()
  const store = state.ports.store()
  state.ports.store = () => ({
    ...store,
    async setConfig(input) {
      const saved = await store.setConfig(input)
      return {
        ...saved,
        finish: async () => {
          expect(state.output.map((line) => JSON.parse(line).path)).toEqual(['fixture/url'])
          throw new RotationStoppedError(
            `rotation stopped: user:local:fixture/other/token#live: row version conflict; run ${PLATFORM_SLUG} config set fixture/url --type url again.`,
          )
        },
      }
    },
  })
  await invoke(['config', 'set', 'fixture/url', '--type', 'url'], state)
  expect(state.warnings).toEqual([
    `saved fixture/url; rotation stopped: user:local:fixture/other/token#live: row version conflict; run ${PLATFORM_SLUG} config set fixture/url --type url again. Give the value on stdin again.`,
  ])
  expect(state.refused()).toBeFalse()
})

test.each([
  { source: 'stdin', flags: [], retryFlags: '' },
  { source: 'environment', flags: [], retryFlags: " --from-env 'FIXTURE_INPUT'" },
  { source: 'stdin', flags: ['--project', 'fixture'], retryFlags: " --project 'fixture'" },
  {
    source: 'stdin',
    flags: ['--space', 'target', '--mode', 'live', '--shared'],
    retryFlags: " --space 'target' --mode 'live' --shared",
  },
  {
    source: 'environment',
    flags: ['--reach', 'target,another', '--mode', 'test', '--account'],
    retryFlags: " --reach 'target,another' --mode 'test' --from-env 'FIXTURE_INPUT' --account",
  },
])(
  'config set prints finish warnings for a value from $source with flags $flags',
  async ({ source, flags, retryFlags }) => {
    const state = fixture()
    const fromEnv = source === 'environment' ? ['--from-env', 'FIXTURE_INPUT'] : []
    state.ports.environment = { FIXTURE_INPUT: 'https://example.test' }
    const store = state.ports.store()
    state.ports.store = () => ({
      ...store,
      async setConfig(input) {
        return {
          ...(await store.setConfig(input)),
          finish: async (retry: string) => [
            `1 visible secret is still on the old key; run ${retry} again.`,
            '2 secrets of other members are still on the old key.',
          ],
        }
      },
    })
    await invoke(['config', 'set', 'fixture/url', '--type', 'url', ...flags, ...fromEnv], state)
    const command = `${PLATFORM_SLUG} config set fixture/url --type url${retryFlags}`
    const stdin = fromEnv.length ? '' : ' Give the value on stdin again.'
    expect(state.warnings).toEqual([
      `1 visible secret is still on the old key; run ${command} again.${stdin}`,
      '2 secrets of other members are still on the old key.',
    ])
  },
)

test('config verbs pass parsed inputs and present service results without secret argv', async () => {
  const state = fixture()
  await invoke(['config', 'set', 'fixture/url', '--type', 'url'], state)
  await invoke(['config', 'get', 'fixture/url'], state)
  await invoke(['config', 'list'], state)
  await invoke(['config', 'delete', 'fixture/url'], state)
  await invoke(['config', 'run', '--path', 'fixture/url', '--', 'fixture-command'], state)
  await invoke(['config', 'check'], state)
  expect(state.setInputs).toEqual([
    {
      path: 'fixture/url',
      type: 'url',
      value: 'https://example.test',
      project,
      scope: 'personal',
      account: undefined,
      reachSpaceIds: undefined,
      mode: 'default',
      environment: 'local',
    },
  ])
  expect(state.deleteInputs).toEqual([
    {
      path: 'fixture/url',
      project,
      scope: 'personal',
      account: undefined,
      mode: 'default',
      environment: 'local',
    },
  ])
  expect(state.runSelections).toEqual([['fixture/url']])
  expect(state.output.map((value) => JSON.parse(value))).toContainEqual({
    path: 'fixture/url',
    variable: 'FIXTURE_URL',
    type: 'url',
    scope: 'user',
    source: 'user',
    projectId: 'project-id',
    mode: 'default',
    environment: 'local',
    value: 'https://example.test',
  })
  expect(state.output.map((value) => JSON.parse(value))).toContainEqual({
    path: 'fixture/url',
    status: 'ok',
  })
  expect(state.output.join('\n')).not.toContain('fixture-secret')
  await expect(
    invoke(['config', 'set', 'fixture/token', 'fixture-secret', '--type', 'token'], fixture()),
  ).rejects.toThrow()
})

test('machine-home setting set and get round-trip without opening a record session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'config-values-machine-'))
  try {
    const state = fixture()
    state.ports.environment = { [CONFIG_HOME_ENV]: root }
    state.ports.hasRecordSession = () => false
    state.ports.configClient = () => {
      throw new Error('record session was opened')
    }
    state.ports.setSetting = setConfigEntry
    state.ports.getSetting = getConfigEntry
    await invoke(['config', 'set', 'machine.browser_tools', 'on'], state)
    await invoke(['config', 'get', 'machine.browser_tools'], state)
    expect(JSON.parse(state.output.at(-1)!)).toMatchObject({
      key: 'machine.browser_tools',
      value: 'on',
      home: 'machine',
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('machine get and list show an environment source and the shadowed stored value', async () => {
  const root = mkdtempSync(join(tmpdir(), 'config-values-source-'))
  try {
    const environment = {
      HOME: root,
      [CONFIG_HOME_ENV]: join(root, 'config'),
      BOTTEGA_HOSTED_URL: 'https://effective.example.test',
    }
    setMachineValue('hub.url', 'https://stored.example.test', environment)
    const state = fixture()
    state.ports.environment = environment
    state.ports.getSetting = getConfigEntry
    state.ports.listMachineSettings = () => listResolvedMachineEntries(environment)

    await invoke(['config', 'get', 'hub.url'], state)
    await invoke(['config', 'list', '--machine'], state)

    const rows = state.output.map((line) => JSON.parse(line))
    const expected = {
      value: 'https://effective.example.test',
      source: 'env:BOTTEGA_HOSTED_URL',
      shadowed: { source: 'machine.toml', value: 'https://stored.example.test' },
    }
    expect(rows[0]).toMatchObject({ key: 'hub.url', ...expected })
    expect(rows).toContainEqual({ key: 'hub.url', scope: 'machine', ...expected })
    expect(rows).toContainEqual({
      key: 'machine.browser_tools',
      value: 'off',
      scope: 'machine',
      source: 'default',
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('config set warns when the process environment shadows the machine write', async () => {
  const root = mkdtempSync(join(tmpdir(), 'config-values-set-warning-'))
  try {
    const state = fixture()
    state.ports.environment = {
      HOME: root,
      [CONFIG_HOME_ENV]: join(root, 'config'),
      BOTTEGA_HOSTED_URL: 'https://effective.example.test',
    }
    state.ports.setSetting = setConfigEntry
    await invoke(['config', 'set', 'hub.url', 'https://stored.example.test'], state)
    expect(state.warnings).toEqual([
      'warning: BOTTEGA_HOSTED_URL overrides hub.url for this process; the stored value was written but is shadowed',
    ])
    expect(readMachineFileValue('hub.url', state.ports.environment)).toBe(
      'https://stored.example.test',
    )
    expect(state.output.join('\n')).not.toContain('https://effective.example.test')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('config set succeeds and warns when the shadowing environment value is malformed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'config-values-set-malformed-shadow-'))
  try {
    const state = fixture()
    const events: string[] = []
    state.ports.environment = {
      HOME: root,
      [CONFIG_HOME_ENV]: join(root, 'config'),
      BOTTEGA_HUB_PORT: 'not-an-integer',
    }
    state.ports.setSetting = setConfigEntry
    state.ports.present = (value) => events.push(`present:${value}`)
    state.ports.warn = (value) => events.push(`warn:${value}`)

    await invoke(['config', 'set', 'hub.port', '9000', '--machine'], state)

    expect(events).toEqual([
      'present:{"key":"hub.port","value":"9000","scope":"machine"}',
      'warn:warning: BOTTEGA_HUB_PORT overrides hub.port for this process; the stored value was written but is shadowed',
    ])
    expect(readMachineFileValue('hub.port', state.ports.environment)).toBe(9000)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('setting names select space scope while path-only flags remain protected', async () => {
  const state = fixture()
  await invoke(['config', 'set', 'autonomy.preset', 'autonomous', '--space', 'fixture'], state)
  await invoke(['config', 'delete', 'autonomy.preset', '--space', 'fixture'], state)
  expect(state.settingInputs[0]).toEqual([
    'set',
    'autonomy.preset',
    'autonomous',
    'space',
    undefined,
  ])
  expect(state.settingInputs[1]).toEqual(['delete', 'autonomy.preset', 'space', undefined])
  await expect(
    invoke(['config', 'set', 'fixture/url', 'unsafe', '--type', 'url'], fixture()),
  ).rejects.toThrow('positional value is accepted only for setting keys')
  await expect(invoke(['config', 'get', 'fixture/url', '--machine'], fixture())).rejects.toThrow(
    '--machine accepts setting keys, not value paths',
  )
  await expect(invoke(['config', 'get', 'unknown.setting'], fixture())).rejects.toThrow(
    'registered setting key families',
  )
})

test('space setting get uses the routed home and resolved destination', async () => {
  const state = fixture()
  await invoke(['config', 'get', 'autonomy.preset', '--space', 'fixture'], state)
  expect(state.projectInputs).toEqual([{ space: 'fixture' }])
  expect(state.settingInputs).toEqual([
    ['get', 'autonomy.preset', 'space', { destinationSpaceId: 'space-id' }],
  ])
})

test('space setting set verifies the written row through its resolved destination', async () => {
  const state = fixture()
  let written = false
  const reads: unknown[] = []
  const client = {
    getEntry: async (
      key: string,
      scope: string,
      environment: string,
      destination: { destinationSpaceId: string },
    ) => {
      reads.push([key, scope, environment, destination])
      if (!written) throw new ConfigClientError('response', '/v1/config/entries', 404)
      return {
        key,
        scope,
        environment,
        value: 'autonomous',
        rowVersion: 1,
        updatedAt: new Date(0).toISOString(),
      }
    },
    putEntry: async (
      key: string,
      input: { scope: 'user' | 'space'; environment: string; value: string },
    ) => {
      written = true
      return {
        key,
        ...input,
        rowVersion: 1,
        updatedAt: new Date(0).toISOString(),
      }
    },
  } as unknown as ConfigClient
  state.ports.configClient = () => client as never
  state.ports.setSetting = setConfigEntry
  await invoke(['config', 'set', 'autonomy.preset', 'autonomous', '--space', 'fixture'], state)
  expect(reads).toEqual([
    ['autonomy.preset', 'space', 'default', { destinationSpaceId: 'space-id' }],
    ['autonomy.preset', 'space', 'default', { destinationSpaceId: 'space-id' }],
  ])
})

test('config list without a record session shows machine values and the sign-in line', async () => {
  const state = fixture()
  state.ports.hasRecordSession = () => false
  state.ports.listMachineSettings = () => [
    {
      key: 'machine.browser_tools',
      value: 'on',
      scope: 'machine',
      source: 'machine.toml',
    },
  ]
  await invoke(['config', 'list'], state)
  expect(state.output).toEqual([
    JSON.stringify({
      key: 'machine.browser_tools',
      value: 'on',
      scope: 'machine',
      source: 'machine.toml',
    }),
    `hosted values need sign-in: ${PLATFORM_SLUG} record sign-in`,
  ])
})

test('config list --json without a record session names the sign-in remedy', async () => {
  const state = fixture()
  state.ports.hasRecordSession = () => false
  state.ports.configClient = () => {
    throw new Error('record session was opened')
  }
  await invoke(['config', 'list', '--json'], state)
  expect(state.output).toEqual([`hosted values need sign-in: ${PLATFORM_SLUG} record sign-in`])
})

test('hub setting argv shapes produce their existing JSON contracts', async () => {
  const hostedRow = {
    key: 'autonomy.stage.review',
    value: 'auto',
    scope: 'user' as const,
    environment: 'default',
    rowVersion: 5,
    updatedAt: new Date(0).toISOString(),
  }
  const hosted = fixture()
  hosted.ports.setSetting = async (
    key: string,
    value: string,
    requested: ConfigHome | undefined,
    expected: number | null | undefined,
  ) => {
    hosted.settingInputs.push(['set', key, value, requested, expected])
    return { home: 'user' as const, row: hostedRow }
  }
  hosted.ports.listSettings = async () => [hostedRow]

  await invoke(
    ['config', 'set', 'autonomy.stage.review', 'auto', '--expect', '4', '--json'],
    hosted,
  )
  expect(ConfigEntrySchema.parse(JSON.parse(hosted.output.pop()!))).toEqual(hostedRow)
  expect(hosted.settingInputs.pop()).toEqual(['set', 'autonomy.stage.review', 'auto', 'user', 4])

  await invoke(['config', 'list', '--json'], hosted)
  const hostedList = JSON.parse(hosted.output.pop()!)
  expect(hostedList).toEqual([{ ...hostedRow, source: 'user' }])
  expect(ConfigEntrySchema.array().parse(hostedList)).toEqual([hostedRow])

  await invoke(['config', 'delete', 'autonomy.stage.review', '--expect', '3'], hosted)
  expect(hosted.settingInputs.pop()).toEqual(['delete', 'autonomy.stage.review', 'user', 3])

  const machine = fixture()
  const machineRow = {
    key: 'autonomy.stage.review',
    value: 'auto',
    scope: 'machine' as const,
  }
  machine.ports.listMachineSettings = () => [{ ...machineRow, source: 'machine.toml' }]
  machine.ports.listStoredMachineSettings = () => [machineRow]

  await invoke(['config', 'list', '--machine', '--json'], machine)
  expect(MachineConfigFileEntrySchema.array().parse(JSON.parse(machine.output.pop()!))).toEqual([
    machineRow,
  ])

  await invoke(['config', 'set', 'autonomy.stage.review', 'auto', '--machine', '--json'], machine)
  expect(MachineConfigFileEntrySchema.parse(JSON.parse(machine.output.pop()!))).toEqual(machineRow)

  await invoke(['config', 'delete', 'autonomy.ship-to', '--machine'], machine)
  expect(machine.settingInputs.pop()).toEqual(['delete', 'autonomy.ship-to', 'machine', undefined])
})

test('config list --machine --json keeps the hub stored-entry contract', async () => {
  const root = mkdtempSync(join(tmpdir(), 'config-values-machine-json-'))
  try {
    const environment = {
      HOME: root,
      [CONFIG_HOME_ENV]: join(root, 'config'),
      BOTTEGA_HOSTED_URL: 'https://effective.example.test',
    }
    setMachineValue('hub.url', 'https://stored.example.test', environment)
    const state = fixture()
    state.ports.environment = environment
    state.ports.listMachineSettings = () => listResolvedMachineEntries(environment)
    state.ports.listStoredMachineSettings = () => listMachineEntries(environment)

    await invoke(['config', 'list', '--machine', '--json'], state)

    const rows = MachineConfigFileEntrySchema.array().parse(JSON.parse(state.output.at(-1)!))
    expect(rows).toEqual([
      { key: 'hub.url', value: 'https://stored.example.test', scope: 'machine' },
    ])
    expect(rows.some((row) => row.key === 'hub.port')).toBeFalse()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('value paths refuse setting JSON and row-version flags', async () => {
  await expect(invoke(['config', 'get', 'fixture/url', '--json'], fixture())).rejects.toThrow(
    'value paths have no JSON form',
  )
  await expect(
    invoke(['config', 'set', 'fixture/url', '--type', 'url', '--json'], fixture()),
  ).rejects.toThrow('value paths have no JSON form')
  await expect(
    invoke(['config', 'set', 'fixture/url', '--type', 'url', '--expect', '1'], fixture()),
  ).rejects.toThrow('value paths have no row-version form')
  await expect(
    invoke(['config', 'list', '--path', 'fixture', '--json'], fixture()),
  ).rejects.toThrow('value paths have no JSON form')
  await expect(
    invoke(['config', 'delete', 'fixture/url', '--expect', '1'], fixture()),
  ).rejects.toThrow('value paths have no row-version form')
})

test('machine setting delete refuses --expect with the hosted-only code and remedy', async () => {
  const root = mkdtempSync(join(tmpdir(), 'config-values-delete-expect-'))
  try {
    const state = fixture()
    state.ports.environment = { [CONFIG_HOME_ENV]: root }
    state.ports.deleteSetting = async (...args: unknown[]) =>
      deleteConfigEntry(...(args as Parameters<typeof deleteConfigEntry>))
    await expect(
      invoke(['config', 'delete', 'machine.browser_tools', '--machine', '--expect', '1'], state),
    ).rejects.toThrow(
      `refusing config key machine.browser_tools: --expect applies only to hosted values\nrefusal: settings.config-expect-hosted-only\ncleared by: drop --expect and delete its machine home with \`${PLATFORM_SLUG} config delete machine.browser_tools --machine\``,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('config run combines project context with exact path selection', async () => {
  const state = fixture()
  await invoke(
    ['config', 'run', '--project', 'fixture', '--path', 'fixture/url', '--', 'fixture-command'],
    state,
  )
  expect(state.runSelections).toEqual([['fixture/url']])
  expect(state.runProjects).toEqual([project])
  expect(state.projectInputs).toEqual([{ project: 'fixture' }])
})

test('config run resolves exact paths in the requested space', async () => {
  const state = fixture()
  await invoke(
    ['config', 'run', '--space', 'target', '--path', 'fixture/url', '--', 'fixture-command'],
    state,
  )
  expect(state.projectInputs).toEqual([{ space: 'target', project: undefined }])
  expect(state.runSelections).toEqual([['fixture/url']])
})

test('config run with a space and no path refuses before resolving the project', async () => {
  const state = fixture()
  await expect(
    invoke(['config', 'run', '--space', 'target', '--', 'fixture-command'], state),
  ).rejects.toThrow('choose --path')
  expect(state.projectInputs).toEqual([])
  expect(state.runSelections).toEqual([])
})

test('config check --all passes the requested space to the all-row check', async () => {
  const state = fixture()
  await invoke(['config', 'check', '--all', '--space', 'target'], state)
  expect(state.allCheckInputs).toEqual([['target']])
})

test('config check --all presents every result and a summary without resolving one project', async () => {
  const state = fixture()
  await invoke(['config', 'check', '--all'], state)
  expect(state.allCheckInputs).toEqual([[]])
  expect(state.projectInputs).toEqual([])
  expect(state.output.map((line) => JSON.parse(line))).toEqual([
    {
      id: 'checked-row',
      path: 'github/token',
      space: 'fixture',
      project: 'fixture',
      scope: 'user',
      mode: 'default',
      environment: 'local',
      status: 'ok',
    },
    { status: 'summary', ok: 1, refused: 0, unchecked: 0 },
  ])
  expect(state.refused()).toBeFalse()
})

test('config check --all exits nonzero for refused rows and unreachable scopes', async () => {
  const state = fixture()
  state.ports.checkAll = (async () => ({
    rows: [
      {
        id: 'refused-row',
        path: 'runpod/api-key',
        space: 'fixture',
        project: 'starship',
        scope: 'user',
        mode: 'default',
        environment: 'local',
        ownerPersonalSpace: false,
        status: 'refused',
        reason: 'HTTP 401',
      },
    ],
    unreachable: [
      {
        status: 'not-reachable',
        project: 'blocked',
        reason: 'record scope is unavailable',
      },
    ],
  })) as never
  await invoke(['config', 'check', '--all'], state)
  expect(state.refused()).toBeTrue()
  expect(state.output.map((line) => JSON.parse(line)).at(-1)).toEqual({
    status: 'summary',
    ok: 0,
    refused: 1,
    unchecked: 0,
  })
  expect(state.output.map((line) => JSON.parse(line))).toContainEqual({
    id: 'refused-row',
    path: 'runpod/api-key',
    space: 'fixture',
    project: 'starship',
    scope: 'user',
    mode: 'default',
    environment: 'local',
    status: 'refused',
    reason: 'HTTP 401',
    deleteCommand: `${PLATFORM_SLUG} config delete runpod/api-key --project starship`,
  })
})

test('personal-space shared delete command uses the accepted space binding', async () => {
  const command = configDeleteCommand({
    path: 'github/token',
    project: null,
    space: 'personal',
    scope: 'space',
    mode: 'default',
    ownerPersonalSpace: true,
  })
  expect(command).toBe(`${PLATFORM_SLUG} config delete github/token --space personal --shared`)
  await expect(invoke(command.split(' ').slice(1), fixture())).resolves.toBeUndefined()
})

test('config check --all refuses every single-selection flag with a remedy', async () => {
  for (const selector of [
    ['--project', 'fixture'],
    ['--mode', 'default'],
    ['--env', 'local'],
  ])
    await expect(invoke(['config', 'check', '--all', ...selector], fixture())).rejects.toThrow(
      'remove those selectors to check all rows, or omit --all to check one selection',
    )
})

test('an empty config listing names what was searched', async () => {
  const state = fixture()
  const original = state.ports.store()
  state.ports.store = () => ({ ...original, listConfig: async () => [] }) as never
  await invoke(['config', 'list', '--project', 'fixture'], state)
  expect(state.output[0]).toContain(
    'searched project fixture, space space-id, personal and shared scopes',
  )
})

test('config set refuses a terminal before reading stdin', async () => {
  const state = fixture()
  let read = false
  state.ports.stdinIsTTY = () => true
  state.ports.stdin = async () => {
    read = true
    return 'https://example.test'
  }
  await expect(invoke(['config', 'set', 'fixture/url', '--type', 'url'], state)).rejects.toThrow(
    'config value must be provided on stdin',
  )
  expect(read).toBeFalse()
  expect(state.setInputs).toEqual([])
})

test('config delete passes the complete set address to the service', async () => {
  const state = fixture()
  await invoke(
    ['config', 'delete', 'fixture/url', '--shared', '--mode', 'live', '--env', 'local'],
    state,
  )
  expect(state.deleteInputs).toEqual([
    {
      path: 'fixture/url',
      project,
      scope: 'shared',
      account: undefined,
      mode: 'live',
      environment: 'local',
    },
  ])
})

test('config set and delete refuse account-shared addresses', async () => {
  await expect(
    invoke(['config', 'set', 'fixture/url', '--type', 'url', '--account', '--shared'], fixture()),
  ).rejects.toThrow('--account and --shared are mutually exclusive')
  await expect(
    invoke(['config', 'delete', 'fixture/url', '--account', '--shared'], fixture()),
  ).rejects.toThrow('--account and --shared are mutually exclusive')
})

test('get, delete and run refuse an invalid name with its required shape', async () => {
  for (const argv of [
    ['config', 'get', 'INVALID'],
    ['config', 'delete', 'INVALID'],
  ])
    await expect(invoke(argv, fixture())).rejects.toThrow(
      'configuration value paths have two or three lower-case slug segments separated by /',
    )
  await expect(
    invoke(['config', 'run', '--path', 'INVALID', '--', 'fixture-command'], fixture()),
  ).rejects.toThrow(
    'config path INVALID is invalid: config path must have two or three lower-case slug segments',
  )
})

test('config migrate validates mapping shape and presents the migration report', async () => {
  const state = fixture()
  await invoke(['config', 'migrate', '--mapping', 'mapping.json', '--dry-run'], state)
  expect(state.output.join('\n')).toContain('fixt…cret')
  const output = state.output.map((line) => JSON.parse(line))
  expect(output).toContainEqual({
    status: 'not-reachable',
    spaceId: 'unreachable-space-id',
    slug: 'unreachable-space',
    reason: 'forbidden',
  })
  expect(output).toContainEqual({ status: 'unused-mapping', name: 'UNUSED_TOKEN' })
  expect(output).toContainEqual({
    status: 'dry-run',
    moved: 0,
    deleted: 0,
    skipped: 0,
  })
  expect(() => parseConfigMigrationMapping('[]')).toThrow('must be a JSON object')
  expect(() =>
    parseConfigMigrationMapping('{"LEGACY_TOKEN":{"path":"fixture/token","extra":true}}'),
  ).toThrow('must be exactly')
  expect(parseConfigMigrationMapping('{"LEGACY_TOKEN":{"skip":true}}')).toEqual({
    LEGACY_TOKEN: { skip: true },
  })
  expect(() => parseConfigMigrationMapping('{"LEGACY_TOKEN":{"skip":false}}')).toThrow(
    'must be exactly',
  )
  expect(() =>
    parseConfigMigrationMapping(
      '{"LEGACY_TOKEN":{"path":"fixture/token","type":"token","skip":true}}',
    ),
  ).toThrow('must be exactly')
})

test('config migrate exits non-zero when the real run would refuse', async () => {
  const state = fixture()
  const original = state.ports.migration()
  state.ports.migration = () =>
    ({
      ...original,
      migrate: async () => ({
        ...(await original.migrate()),
        refusals: ['mapping is required'],
      }),
    }) as never
  await invoke(['config', 'migrate', '--mapping', 'mapping.json', '--dry-run'], state)
  expect(state.refused()).toBeTrue()
})

test('config migrate forwards the resolved destination only for a named space', async () => {
  const state = fixture()
  const migrationInputs: [destinationSpaceId?: string][] = []
  const original = state.ports.migration
  state.ports.migration = (...input: [destinationSpaceId?: string]) => {
    migrationInputs.push(input)
    return original()
  }
  const args = ['config', 'migrate', '--mapping', 'mapping.json', '--dry-run']
  await invoke([...args, '--space', 'target'], state)
  await invoke(args, state)
  expect(migrationInputs).toEqual([[project.destinationSpaceId], []])
  expect(state.projectInputs).toEqual([{ space: 'target' }])
})
