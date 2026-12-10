import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type ConfigClient,
  ConfigClientError,
  type ConfigEntry,
} from '../../../shared/config-client.ts'
import { ConfigEntrySchema, MachineConfigFileEntrySchema } from '../../../shared/config-contract.ts'
import { CONFIG_HOME_ENV } from '../../../shared/config-directory.ts'
import { writeHostedConfigIdentity } from '../../../shared/hosted-config-space.ts'
import {
  installRecordSessionRunner,
  memoryRecordSession,
} from '../../test/fixtures/record-session.ts'
import { setRemedy } from '../config/config-entry-policy.ts'
import { getConfigEntry, listEntries, setConfigEntry } from '../config/config-service.ts'
import { secretWriteTarget } from '../config/secret-write-target.ts'
import {
  assertConfigWriteAllowed,
  configGetRequest,
  configListPresentation,
  configReadDestination,
  configReadPresentation,
  configSetPresentation,
  configSpaceSelection,
  configWriteTarget,
  deleteSelectedConfig,
  register,
} from './config.ts'
import { drainStdout } from './support.ts'

async function runRetiredSecret(argv: string[]): Promise<void> {
  const program = new Command().enablePositionalOptions().exitOverride()
  register(program, undefined, 'machine-config')
  await program.parseAsync(['machine-config', 'secret', ...argv], { from: 'user' })
}

test('machine config secret set exits non-zero with its config set remedy', async () => {
  await expect(runRetiredSecret(['set', 'FIXTURE_SECRET', '--space', 'fixture'])).rejects.toThrow(
    `${PLATFORM_SLUG} machine config secret set is retired; use ${PLATFORM_SLUG} config set <path>`,
  )
})

test('machine config secret list exits non-zero with its config list remedy', async () => {
  await expect(runRetiredSecret(['list'])).rejects.toThrow(
    `${PLATFORM_SLUG} machine config secret list is retired; use ${PLATFORM_SLUG} config list`,
  )
})

test('machine config secret delete exits non-zero with its config delete remedy', async () => {
  await expect(
    runRetiredSecret(['delete', 'FIXTURE_SECRET', '--space', 'fixture']),
  ).rejects.toThrow(
    `${PLATFORM_SLUG} machine config secret delete is retired; use ${PLATFORM_SLUG} config delete <path>`,
  )
})

test('machine config secret run exits non-zero with its config run remedy', async () => {
  await expect(runRetiredSecret(['run', '--name', 'FIXTURE_SECRET', '--', 'command'])).rejects.toThrow(
    `${PLATFORM_SLUG} machine config secret run is retired; use ${PLATFORM_SLUG} config run --path <path> -- <command>`,
  )
})

const row = {
  key: 'autonomy.stage.review',
  environment: 'default',
  scope: 'user' as const,
  value: 'review',
  rowVersion: 3,
  updatedAt: '2026-09-25T12:00:00.000Z',
}

const operatorPid = 400
const operatorInventory = {
  ascertainable: true as const,
  rows: [
    {
      pid: operatorPid,
      ppid: 1,
      pgid: operatorPid,
      command: `${PLATFORM_SLUG} machine config set`,
    },
  ],
}

test('config list --json presents the structured rows', () => {
  expect(JSON.parse(configListPresentation([row], true)[0]!)).toEqual([row])
})

test('machine credentials shows credential times and preserves the JSON array', async () => {
  const credentials = [
    {
      id: 'credential-a',
      name: 'machine:fixture-machine',
      machineId: 'fixture-machine',
      start: 'btg_fixture',
      createdAt: '2026-12-01T12:00:00.000Z',
      lastRequest: '2026-12-02T03:04:05.000Z',
    },
  ]
  const previousFetch = globalThis.fetch
  const previousRecordApi = process.env.BOTTEGA_RECORD_API_URL
  const originalWrite = process.stdout.write
  const session = memoryRecordSession()
  const stdout: string[] = []
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  session.setToken('fixture-token')
  installRecordSessionRunner(session.runner)
  globalThis.fetch = (async () => Response.json({ credentials })) as unknown as typeof fetch
  process.stdout.write = ((value: unknown, encodingOrCallback?: unknown, callback?: unknown) => {
    stdout.push(String(value))
    const done = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback
    if (typeof done === 'function') done()
    return true
  }) as typeof process.stdout.write

  try {
    const humanProgram = new Command().enablePositionalOptions().exitOverride()
    register(humanProgram)
    await humanProgram.parseAsync(['config', 'machine', 'credentials'], { from: 'user' })
    await drainStdout()
    expect(stdout.join('')).toBe(
      'machine:fixture-machine\tbtg_fixture\t2026-12-01T12:00:00.000Z\t2026-12-02T03:04:05.000Z\n',
    )

    stdout.length = 0
    const jsonProgram = new Command().enablePositionalOptions().exitOverride()
    register(jsonProgram)
    await jsonProgram.parseAsync(['config', 'machine', 'credentials', '--json'], { from: 'user' })
    await drainStdout()
    expect(JSON.parse(stdout.join(''))).toEqual(credentials)
  } finally {
    process.stdout.write = originalWrite
    globalThis.fetch = previousFetch
    installRecordSessionRunner(null)
    if (previousRecordApi === undefined) delete process.env.BOTTEGA_RECORD_API_URL
    else process.env.BOTTEGA_RECORD_API_URL = previousRecordApi
  }
})

test('config set JSON for hosted and machine homes parses with the hub consumer contracts', async () => {
  const destinations: Array<{ destinationSpaceId: string }> = []
  const client = {
    whoami: async () => ({ personalSpaceId: 'space-personal', memberships: [] }),
    putEntry: async (
      _key: string,
      _input: unknown,
      destination: { destinationSpaceId: string },
    ) => {
      destinations.push(destination)
      return { ...row, rowVersion: 4 }
    },
  } as unknown as ConfigClient
  const hosted = await setConfigEntry('autonomy.stage.review', 'review', 'user', null, client)
  expect(destinations).toEqual([{ destinationSpaceId: 'space-personal' }])
  expect(ConfigEntrySchema.parse(JSON.parse(configSetPresentation(hosted)))).toEqual({
    ...row,
    rowVersion: 4,
  })

  const root = mkdtempSync(join(tmpdir(), 'config-set-presentation-'))
  try {
    const env = { HOME: root, [CONFIG_HOME_ENV]: join(root, 'config') }
    const machine = await setConfigEntry('hub.port', '9000', 'machine', undefined, undefined, env)
    expect(MachineConfigFileEntrySchema.parse(JSON.parse(configSetPresentation(machine)))).toEqual({
      key: 'hub.port',
      value: '9000',
      scope: 'machine',
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('config get presents the local autonomy value that outranks a hosted row', () => {
  expect(
    configReadPresentation(
      {
        key: 'autonomy.preset',
        value: 'manual',
        home: 'user',
        source: 'hosted user scope',
        ignoredHostedScopes: [],
        outrankingMachineValue: 'autonomous',
      },
      false,
    ),
  ).toEqual([
    'manual',
    'source: hosted user scope',
    'machine.toml value outranks it at the local user scope: autonomous',
  ])
})

test('an orchestrator worker run cannot write autonomy while an operator process can', () => {
  expect(() =>
    assertConfigWriteAllowed('autonomy.release', 'promote', { BOTTEGA_RUN_ID: '6731' }),
  ).toThrow(
    `refusing operator-only machine config write from an orchestrator worker run; an operator must run ${PLATFORM_SLUG} machine config set autonomy.ship-to production`,
  )
  expect(() =>
    assertConfigWriteAllowed('autonomy.release', 'promote', {}, operatorPid, operatorInventory),
  ).not.toThrow()
})

test('a descendant of an orchestrator run executor cannot write autonomy after unsetting its run id', () => {
  const inventory = {
    ascertainable: true as const,
    rows: [
      { pid: 100, ppid: 1, pgid: 100, command: 'bun orchestrator/src/run/exec.ts 6731 prompt job' },
      { pid: 200, ppid: 100, pgid: 100, command: 'codex worker' },
      {
        pid: 300,
        ppid: 200,
        pgid: 100,
        command: `${PLATFORM_SLUG} machine config set autonomy.release promote`,
      },
    ],
  }
  expect(() => assertConfigWriteAllowed('autonomy.release', 'promote', {}, 300, inventory)).toThrow(
    'refusing operator-only machine config write from an orchestrator worker run',
  )
  expect(() =>
    assertConfigWriteAllowed('autonomy.release', 'promote', {}, 400, inventory),
  ).not.toThrow()
})

test('an orchestrator worker run cannot change machine delegation', () => {
  expect(() =>
    assertConfigWriteAllowed('delegation.implement', 'harness', { BOTTEGA_RUN_ID: '6731' }),
  ).toThrow(
    `refusing operator-only machine config write from an orchestrator worker run; an operator must run ${PLATFORM_SLUG} machine config set --machine delegation.implement harness`,
  )
  expect(() =>
    assertConfigWriteAllowed('delegation.review', undefined, { BOTTEGA_RUN_ID: '6731' }),
  ).toThrow(
    `refusing operator-only machine config write from an orchestrator worker run; an operator must run ${PLATFORM_SLUG} machine config delete --machine delegation.review`,
  )
})

test('an explicit invalid ship-to write is refused with the shared allowed list', () => {
  expect(() =>
    assertConfigWriteAllowed('autonomy.release', 'automatic', {}, operatorPid, operatorInventory),
  ).toThrow('expected one of branch, trunk, production')
})

test('config writes route user scope to personal space and named scope independently of active space', async () => {
  const client = {
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: 'active-space',
      personalSpaceId: 'personal-space',
      memberships: [
        { space_id: 'active-space', slug: 'active', permission: 'write' },
        { space_id: 'personal-space', slug: 'personal', permission: 'write' },
        { space_id: 'named-space', slug: 'named', permission: 'write' },
      ],
    }),
  } as unknown as ConfigClient

  await expect(configWriteTarget('machine config set', undefined, client)).resolves.toEqual({
    scope: 'user',
    destination: { destinationSpaceId: 'personal-space' },
  })
  await expect(configWriteTarget('machine config set', 'named', client)).resolves.toEqual({
    scope: 'space',
    destination: { destinationSpaceId: 'named-space' },
    spaceSlug: 'named',
  })
  await expect(configWriteTarget('machine config set', 'missing', client)).rejects.toThrow(
    'not a member of record space missing',
  )
})

test('config get accepts flag-first active space and key-first active or named space grammar', async () => {
  const parsed: Array<ReturnType<typeof configGetRequest>> = []
  const program = new Command().name(PLATFORM_SLUG).enablePositionalOptions().exitOverride()
  register(program)
  const get = program.commands
    .find((command) => command.name() === 'config')!
    .commands.find((command) => command.name() === 'get')!
  get.action((key, options) => {
    parsed.push(configGetRequest(key, options.space))
  })

  await program.parseAsync(['config', 'get', '--space', 'autonomy.preset'], { from: 'user' })
  await program.parseAsync(['config', 'get', 'autonomy.preset', '--space'], { from: 'user' })
  await program.parseAsync(['config', 'get', 'autonomy.preset', '--space', 'other'], {
    from: 'user',
  })

  expect(parsed).toEqual([
    { key: 'autonomy.preset', space: true },
    { key: 'autonomy.preset', space: true },
    { key: 'autonomy.preset', space: 'other' },
  ])
})

test('config space selection refuses empty and bare write slugs with the supplied remedy', () => {
  const remedy = () =>
    `${PLATFORM_SLUG} machine config set autonomy.preset autonomous --space <slug>`
  for (const verb of ['delete', 'get', 'list', 'secret delete', 'secret set', 'set'] as const) {
    expect(() => configSpaceSelection(verb, '', verb === 'get' || verb === 'list', remedy)).toThrow(
      `refusing machine config ${verb}: --space requires a slug; retry \`${remedy()}\``,
    )
  }
  expect(() => configSpaceSelection('set', true, false, remedy)).toThrow(
    'refusing machine config set: --space requires a slug',
  )
})

test('config delete refuses an empty space slug before deleting', async () => {
  let deletes = 0
  const client = {
    deleteEntry: async () => {
      deletes += 1
      return { deleted: true as const }
    },
  } as unknown as ConfigClient

  await expect(deleteSelectedConfig('display.timezone', { space: '' }, client)).rejects.toThrow(
    `refusing machine config delete: --space requires a slug; retry \`${PLATFORM_SLUG} machine config delete display.timezone --space <slug>\``,
  )
  expect(deletes).toBe(0)
})

test('config set remedy preserves replacement tokens in the value', () => {
  expect(setRemedy('autonomy.preset', 'space', 'other', 'on$&')).toBe(
    `${PLATFORM_SLUG} machine config set autonomy.preset on$& --space other`,
  )
})

test('named-space config reads route to the same destination as the write', async () => {
  const rows = new Map<string, ConfigEntry>()
  const destinationId = (destination: { destinationSpaceId?: string }) =>
    destination.destinationSpaceId ?? 'active-space'
  const storedAt = (key: string, scope: string, destination: { destinationSpaceId?: string }) =>
    `${destinationId(destination)}:${scope}:${key}`
  const client = {
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: 'active-space',
      personalSpaceId: 'personal-space',
      memberships: [
        { space_id: 'active-space', slug: 'active', permission: 'write' },
        { space_id: 'personal-space', slug: 'personal', permission: 'write' },
        { space_id: 'other-space', slug: 'other', permission: 'write' },
      ],
    }),
    getEntry: async (
      key: string,
      scope: string,
      _environment: string,
      destination: { destinationSpaceId?: string } = {},
    ) => {
      const stored = rows.get(storedAt(key, scope, destination))
      if (!stored) throw new ConfigClientError('response', `/v1/config/entries/${key}`, 404)
      return stored
    },
    putEntry: async (
      key: string,
      input: { scope: 'user' | 'space'; environment: string; value: string },
      destination: { destinationSpaceId: string },
    ) => {
      const stored = {
        key,
        environment: input.environment,
        scope: input.scope,
        value: input.value,
        rowVersion: 1,
        updatedAt: '2026-11-18T12:00:00.000Z',
      }
      rows.set(storedAt(key, input.scope, destination), stored)
      return stored
    },
    listEntries: async (_environment: string, destination: { destinationSpaceId?: string } = {}) =>
      [...rows.entries()]
        .filter(([location]) => location.startsWith(`${destinationId(destination)}:`))
        .map(([, stored]) => stored),
  } as unknown as ConfigClient

  const target = await configWriteTarget('machine config set', 'other', client)
  const written = await setConfigEntry(
    'autonomy.stage.review',
    'review',
    target.scope,
    undefined,
    client,
    process.env,
    () => client,
    {
      destination: target.destination,
      remedy: `${PLATFORM_SLUG} machine config set autonomy.stage.review review --space other`,
    },
  )
  if (!('environment' in written.row)) throw new Error('expected a hosted row')

  const named = await configReadDestination('machine config get', 'other', client)
  await expect(
    getConfigEntry('autonomy.stage.review', 'space', client, process.env, () => client, named),
  ).resolves.toMatchObject({ value: 'review', home: 'space' })
  await expect(
    getConfigEntry('autonomy.stage.review', undefined, client, process.env, () => client),
  ).rejects.toThrow()
  await expect(
    getConfigEntry(
      'autonomy.stage.review',
      'space',
      client,
      process.env,
      () => client,
      await configReadDestination('machine config get', true, client),
    ),
  ).rejects.toThrow()

  expect(await listEntries(client, named)).toEqual([written.row])
  expect(
    await listEntries(client, await configReadDestination('machine config list', true, client)),
  ).toEqual([])
  expect(await listEntries(client)).toEqual([])
})

test('an unflagged secret write uses the machine pinned space instead of personal space', async () => {
  const root = mkdtempSync(join(tmpdir(), 'secret-write-target-'))
  try {
    const pinnedSpaceId = '01990000-0000-7000-8000-000000000011'
    const userId = '01990000-0000-7000-8000-000000000012'
    const env = { HOME: root, [CONFIG_HOME_ENV]: join(root, 'config') }
    writeHostedConfigIdentity({ spaceId: pinnedSpaceId, userId }, env)
    const client = {
      whoami: async () => ({
        user: { id: userId },
        activeSpaceId: pinnedSpaceId,
        personalSpaceId: '01990000-0000-7000-8000-000000000099',
        memberships: [],
      }),
    } as unknown as ConfigClient

    await expect(secretWriteTarget(undefined, client, env)).resolves.toEqual({
      scope: 'user',
      destination: { destinationSpaceId: pinnedSpaceId },
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a config write without a personal space names the record sign-in remedy', async () => {
  const client = {
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: null,
      personalSpaceId: null,
      memberships: [],
    }),
  } as unknown as ConfigClient

  await expect(configWriteTarget('machine config set', undefined, client)).rejects.toThrow(
    `${PLATFORM_SLUG} record sign-in`,
  )
})
