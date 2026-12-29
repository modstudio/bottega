import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { getDoc } from '../../test/fixtures/doc-local-read.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import {
  installRecordSessionRunner,
  memoryRecordSession,
} from '../../test/fixtures/record-session.ts'
import { setDoc } from '../doc/docs.ts'
import { upsertProject } from '../project/projects.ts'
import type { RecordApiClient, RecordDocUpsertInput } from '../record/record-api-client.ts'
import { managedSshFiles } from '../ssh/ssh-file-layout.ts'
import { hostsHeader, metadataLine } from '../ssh/ssh-open-policy.ts'
import { parseStoredOwnedSettings, serializeOwnedSettings } from './settings.ts'
import {
  migrateStoredSettingsEnvironmentNames,
  restoreStoredSettingsEnvironmentNames,
  settingsAdoptCommand,
  settingsEnvImportCommand,
  settingsRenderWriteCommand,
  settingsRestoreCommand,
} from './settings-apply-commands.ts'
import { settingsRenderCheckCommand } from './settings-commands.ts'
import { settingsEnvCommand } from './settings-env-commands.ts'
import { settingsSubagentsCommand } from './settings-subagents.ts'

const OWNER = '01990000-0000-7000-8000-000000000001'
const priorHome = process.env.HOME
const priorState = process.env.BOTTEGA_STATE_HOME
const priorApiUrl = process.env.BOTTEGA_RECORD_API_URL
let root = ''
let claude = ''
let hostedClient: RecordApiClient
let hostedBody: string | null = null
let hostedWrites: RecordDocUpsertInput[] = []

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'settings-apply-'))
  claude = join(root, '.claude')
  mkdirSync(claude)
  process.env.HOME = root
  process.env.BOTTEGA_STATE_HOME = join(root, 'state')
  process.env.BOTTEGA_RECORD_API_URL = 'https://record-api.example.test'
  const session = memoryRecordSession()
  session.setToken('fixture-session')
  installRecordSessionRunner(session.runner)
  const inner = createMemoryRecordApiClient()
  hostedBody = null
  hostedWrites = []
  hostedClient = {
    ...inner,
    listDocs: async (query, destination) => {
      const result = await inner.listDocs(query, destination)
      return {
        ...result,
        items: result.items.map((item) =>
          hostedBody !== null &&
          item.scope === 'settings' &&
          item.subject === null &&
          item.owner === OWNER &&
          item.slug === 'settings'
            ? { ...item, body: hostedBody }
            : item,
        ),
      }
    },
    upsertDoc: async (input, destination) => {
      hostedWrites.push(input)
      return inner.upsertDoc(input, destination)
    },
  }
  installRecordApiClient(hostedClient)
})

afterEach(() => {
  if (priorHome === undefined) delete process.env.HOME
  else process.env.HOME = priorHome
  if (priorState === undefined) delete process.env.BOTTEGA_STATE_HOME
  else process.env.BOTTEGA_STATE_HOME = priorState
  if (priorApiUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
  else process.env.BOTTEGA_RECORD_API_URL = priorApiUrl
  installRecordSessionRunner(null)
  rmSync(root, { recursive: true, force: true })
})

function flags(values: Record<string, string | string[] | boolean>) {
  return {
    has: (name: string) => Boolean(values[name]),
    flag: (name: string) => (typeof values[name] === 'string' ? String(values[name]) : undefined),
    values: (name: string) => {
      const value = values[name]
      return Array.isArray(value) ? value.map(String) : typeof value === 'string' ? [value] : []
    },
  }
}

function shown(cwd = root) {
  const logs: string[] = []
  let code = 0
  return {
    logs,
    code: () => code,
    port: {
      log: (...values: unknown[]) => logs.push(values.join(' ')),
      exitCode: (value: number) => {
        code = value
      },
      cwd: () => cwd,
    },
  }
}

async function seedUser(environment: { env?: Record<string, string>; envKeys?: string[] } = {}) {
  await setDoc({
    scope: 'settings',
    subject: null,
    owner: OWNER,
    slug: 'settings',
    title: 'settings',
    body: serializeOwnedSettings({
      permissions: {},
      hooks: {},
      env: environment.env,
      envKeys: environment.envKeys ?? [],
    }),
    delivery: 'demand',
    reason: 'fixture',
  })
}

async function seedFutureUser(): Promise<string> {
  await seedUser({ envKeys: ['NEW_NAME'] })
  const page = await hostedClient.listDocs({
    scope: 'settings',
    subject: null,
    owner: OWNER,
    slug: 'settings',
  })
  const row = page.items[0]
  if (!row || typeof row.body !== 'string') throw new Error('hosted settings fixture is missing')
  const parsed = JSON.parse(row.body) as Record<string, unknown>
  const body = JSON.stringify({
    ...parsed,
    options: { subagentHooks: 'on', futureOption: 1 },
  })
  hostedBody = body
  hostedWrites = []
  return body
}

const readLocalUserSettings = async () => ({
  owner: OWNER,
  row: getDoc('settings', null, 'settings', OWNER),
})

const readHostedUserSettings = async () => {
  const page = await hostedClient.listDocs({
    scope: 'settings',
    subject: null,
    owner: OWNER,
    slug: 'settings',
  })
  const row = page.items[0]
  return {
    owner: OWNER,
    row: row && typeof row.body === 'string' ? { body: row.body, revision: 'hosted' } : null,
  }
}

describe('future settings edit refusals', () => {
  const adapters = [
    {
      name: 'env set',
      prepare: () => {},
      edit: () => settingsEnvCommand('set', 'PLAIN', 'value'),
    },
    {
      name: 'env unset',
      prepare: () => {},
      edit: () => settingsEnvCommand('unset', 'PLAIN'),
    },
    {
      name: 'env import',
      prepare: () =>
        writeFileSync(join(claude, 'settings.json'), JSON.stringify({ env: { NEXT: 'value' } })),
      edit: () => settingsEnvImportCommand(flags({ user: true }), shown().port),
    },
    {
      name: 'adopt',
      prepare: () =>
        writeFileSync(
          join(claude, 'settings.local.json'),
          JSON.stringify({ permissions: { allow: ['Bash(git status)'] } }),
        ),
      edit: () => settingsAdoptCommand(flags({ user: true, all: true }), [], shown().port),
    },
    {
      name: 'environment-name migrate',
      prepare: () => {},
      edit: () =>
        migrateStoredSettingsEnvironmentNames((name) =>
          name === 'NEW_NAME' ? 'MIGRATED_NAME' : null,
        ),
    },
    {
      name: 'environment-name restore',
      prepare: () => {},
      edit: () =>
        restoreStoredSettingsEnvironmentNames([{ oldName: 'OLD_NAME', newName: 'NEW_NAME' }]),
    },
    {
      name: 'subagent choice',
      prepare: () => {},
      edit: () => settingsSubagentsCommand('allow', { read: readHostedUserSettings }),
    },
  ]

  for (const adapter of adapters) {
    test(`${adapter.name} refuses a future options key without changing the row`, async () => {
      adapter.prepare()
      const body = await seedFutureUser()

      await expect(adapter.edit()).rejects.toThrow(
        new RegExp(`options\\.futureOption.*upgrade ${PLATFORM_NAME}`, 's'),
      )
      const page = await hostedClient.listDocs({
        scope: 'settings',
        subject: null,
        owner: OWNER,
        slug: 'settings',
      })
      expect(page.items[0]?.body).toBe(body)
      expect(hostedWrites).toEqual([])
    })
  }
})

test('stored settings environment migration can be restored from its recorded name pairs', async () => {
  const oldName = ['ORCH', 'RECORD', 'MIGRATE', 'URL'].join('_')
  const newName = 'BOTTEGA_RECORD_MIGRATE_URL'
  await seedUser()
  const row = getDoc('settings', null, 'settings', OWNER)!
  await setDoc({
    scope: 'settings',
    subject: null,
    owner: OWNER,
    slug: 'settings',
    title: 'settings',
    body: serializeOwnedSettings({
      permissions: {},
      hooks: {},
      envKeys: [oldName],
    }),
    delivery: 'demand',
    reason: 'legacy fixture',
    expectedRevision: row.revision!,
  })

  const migrations = await migrateStoredSettingsEnvironmentNames((name) =>
    name === oldName ? newName : null,
  )
  expect(migrations).toEqual([{ oldName, newName }])
  await restoreStoredSettingsEnvironmentNames(migrations)
  expect(
    parseStoredOwnedSettings(getDoc('settings', null, 'settings', OWNER)!.body).envKeys,
  ).toEqual([oldName])
})

describe('settings env import', () => {
  test('dry-run tolerates unknown stored keys because it writes nothing', async () => {
    writeFileSync(join(claude, 'settings.json'), JSON.stringify({ env: { NEXT: 'value' } }))
    const body = await seedFutureUser()
    await settingsEnvImportCommand(flags({ user: true, 'dry-run': true }), shown().port)
    expect((await readHostedUserSettings()).row?.body).toBe(body)
    expect(hostedWrites).toEqual([])
  })

  test('unknown stored keys refuse before changing settings.env', async () => {
    writeFileSync(join(claude, 'settings.json'), JSON.stringify({ env: { NEXT: 'value' } }))
    writeFileSync(join(claude, 'settings.env'), 'EXISTING="kept"\n', { mode: 0o600 })
    await seedFutureUser()

    await expect(settingsEnvImportCommand(flags({ user: true }), shown().port)).rejects.toThrow(
      new RegExp(`options\\.futureOption.*upgrade ${PLATFORM_NAME}`, 's'),
    )
    expect(readFileSync(join(claude, 'settings.env'), 'utf8')).toBe('EXISTING="kept"\n')
  })

  test('never sends or prints a sentinel value', async () => {
    const sentinel = 'sentinel-env-value-that-must-not-escape'
    writeFileSync(join(claude, 'settings.json'), JSON.stringify({ env: { API_TOKEN: sentinel } }))
    const captured: unknown[] = []
    const inner = createMemoryRecordApiClient()
    installRecordApiClient({
      ...inner,
      upsertDoc: async (input, destination) => {
        captured.push(input)
        return inner.upsertDoc(input, destination)
      },
    })
    await seedUser()
    captured.length = 0
    const output = shown()
    await settingsEnvImportCommand(flags({ user: true }), output.port)
    const stored = getDoc('settings', null, 'settings', OWNER)
    expect(parseStoredOwnedSettings(stored!.body).envKeys).toEqual(['API_TOKEN'])
    expect(JSON.stringify(captured)).not.toContain(sentinel)
    expect(stored!.body).not.toContain(sentinel)
    expect(output.logs.join('\n')).not.toContain(sentinel)
    expect(output.logs.join('\n')).toContain('API_TOKEN')

    const extra = 'another-sentinel-value-that-must-not-escape'
    writeFileSync(
      join(claude, 'settings.json'),
      JSON.stringify({ env: { API_TOKEN: sentinel, EXTRA: extra }, permissions: {}, hooks: {} }),
    )
    const drift = shown()
    await settingsRenderCheckCommand(flags({ user: true, check: true }), drift.port)
    expect(drift.logs.join('\n')).toContain('added env key EXTRA')
    expect(drift.logs.join('\n')).not.toContain(sentinel)
    expect(drift.logs.join('\n')).not.toContain(extra)
  })

  test('refuses a project env target', async () => {
    await expect(
      settingsEnvImportCommand(flags({ project: 'fixture' }), shown().port),
    ).rejects.toThrow(/project settings are tracked in git/)
  })

  test('skips names already owned as plain canonical values', async () => {
    writeFileSync(
      join(claude, 'settings.json'),
      JSON.stringify({ env: { PLAIN: 'canonical', PRIVATE: 'from-file' } }),
    )
    await seedUser({ env: { PLAIN: 'canonical' } })
    const output = shown()
    await settingsEnvImportCommand(flags({ user: true }), output.port)

    const stored = parseStoredOwnedSettings(getDoc('settings', null, 'settings', OWNER)!.body)
    expect(stored.env).toEqual({ PLAIN: 'canonical' })
    expect(stored.envKeys).toEqual(['PRIVATE'])
    expect(readFileSync(join(claude, 'settings.env'), 'utf8')).toContain('PRIVATE=')
    expect(readFileSync(join(claude, 'settings.env'), 'utf8')).not.toContain('PLAIN=')
    expect(output.logs.join('\n')).toContain('skipped plain env: 1 PLAIN')
  })

  test('malformed JSON never exposes a sentinel in command output or error', async () => {
    const sentinel = 'sentinel-malformed-command-value'
    writeFileSync(join(claude, 'settings.json'), `{"env":{"TOKEN":"${sentinel}"}`)
    await seedUser()
    const output = shown()
    let message = ''
    try {
      await settingsEnvImportCommand(flags({ user: true }), output.port)
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toContain('cannot parse JSON')
    expect(message).not.toContain(sentinel)
    expect(output.logs.join('\n')).not.toContain(sentinel)
  })
})

describe('settings subagents', () => {
  test('a missing row names the import command that clears the refusal', async () => {
    await expect(settingsSubagentsCommand()).rejects.toThrow(
      `${PLATFORM_SLUG} machine settings import --user`,
    )
  })

  test('block and allow round trip the option and report its source', async () => {
    await seedUser()
    expect(
      await settingsSubagentsCommand(undefined, { read: readLocalUserSettings }),
    ).toMatchObject({ blocking: 'off', source: 'default' })
    expect(await settingsSubagentsCommand('block', { read: readLocalUserSettings })).toMatchObject({
      blocking: 'on',
      source: 'user',
      changed: true,
    })
    expect(
      parseStoredOwnedSettings(getDoc('settings', null, 'settings', OWNER)!.body).options,
    ).toEqual({ subagentHooks: 'on' })
    expect(await settingsSubagentsCommand('allow', { read: readLocalUserSettings })).toMatchObject({
      blocking: 'off',
      source: 'default',
      changed: true,
    })
    expect(
      parseStoredOwnedSettings(getDoc('settings', null, 'settings', OWNER)!.body),
    ).not.toHaveProperty('options')
  })

  test('unknown choice lists allow and block', async () => {
    await expect(settingsSubagentsCommand('maybe')).rejects.toThrow(/allow or block/)
  })

  test('refuses to change a row whose read has no revision', async () => {
    await expect(
      settingsSubagentsCommand('block', {
        read: async () => ({
          owner: OWNER,
          row: {
            body: serializeOwnedSettings({ permissions: {}, hooks: {}, envKeys: [] }),
            revision: null,
          },
        }),
      }),
    ).rejects.toThrow(
      'refusing settings subagents: the settings row has no revision\nrefusal: settings.subagents-row-no-revision\ncleared by: upgrade the hosted record, then retry the command',
    )
  })
})

describe('settings render write', () => {
  test('a fresh file writes owned settings and plain env while reporting every missing name', async () => {
    await setDoc({
      scope: 'settings',
      subject: null,
      owner: OWNER,
      slug: 'settings',
      title: 'settings',
      body: serializeOwnedSettings({
        permissions: { allow: ['Bash(test *)'] },
        hooks: {},
        env: { PLAIN: 'plain' },
        envKeys: ['MISSING_A', 'MISSING_B'],
      }),
      delivery: 'demand',
      reason: 'missing environment fixture',
    })
    const output = shown()

    await settingsRenderWriteCommand(
      flags({ user: true, write: true, yes: true }),
      output.port,
      () => false,
    )

    const rendered = JSON.parse(readFileSync(join(claude, 'settings.json'), 'utf8'))
    expect(rendered.permissions).toEqual({ allow: ['Bash(test *)'] })
    expect(Object.keys(rendered.hooks).length).toBeGreaterThan(0)
    expect(rendered.env).toEqual({ PLAIN: 'plain' })
    expect(output.logs.join('\n')).toContain('MISSING_A')
    expect(output.logs.join('\n')).toContain('MISSING_B')
    expect(output.logs.join('\n')).not.toContain('plain')
    expect(output.code()).toBe(1)
  })

  test('without --yes prints a names-and-counts plan and writes nothing', async () => {
    writeFileSync(
      join(claude, 'settings.json'),
      `${JSON.stringify({ env: { OLD_KEY: 'private' }, permissions: {}, hooks: {} }, null, 2)}\n`,
    )
    writeFileSync(join(claude, 'settings.env'), 'OLD_KEY="private"\n', { mode: 0o600 })
    await seedUser()
    const before = readFileSync(join(claude, 'settings.json'), 'utf8')
    const output = shown()
    await settingsRenderWriteCommand(flags({ user: true, write: true }), output.port, () => false)
    expect(output.code()).toBe(1)
    expect(readFileSync(join(claude, 'settings.json'), 'utf8')).toBe(before)
    expect(output.logs.join('\n')).toContain('env keys removed: 1 OLD_KEY')
    expect(output.logs.join('\n')).not.toContain('private')
  })

  test('refuses a registered project main checkout', async () => {
    installRecordApiClient({
      ...createMemoryRecordApiClient(),
      whoami: async () => ({
        user: { id: 'user-a' },
        activeSpaceId: 'space-a',
        personalSpaceId: 'space-a',
        memberships: [{ space_id: 'space-a', slug: 'space-a', permission: 'write' }],
      }),
    })
    mkdirSync(join(root, '.claude'), { recursive: true })
    writeFileSync(join(root, '.claude', 'settings.json'), '{}\n')
    upsertProject({
      recordId: newRecordId(),
      name: 'main-fixture',
      path: root,
      stack: null,
      canon: true,
      settings: { managedContext: true, space: 'space-a' },
    })
    await setDoc({
      scope: 'settings',
      subject: 'main-fixture',
      slug: 'settings',
      title: 'settings',
      body: serializeOwnedSettings({ permissions: {}, hooks: {}, envKeys: [] }),
      reason: 'fixture',
    })
    await expect(
      settingsRenderWriteCommand(
        flags({ project: 'main-fixture', write: true, yes: true }),
        shown(root).port,
        () => false,
      ),
    ).rejects.toThrow(/registered main checkout.*commit the settings change, and land it/s)
  })

  test('protects env values until imported and permits an explicit drop', async () => {
    const settings = join(claude, 'settings.json')
    writeFileSync(
      settings,
      `${JSON.stringify({ env: { ONLY_HERE: 'private' }, permissions: {}, hooks: {} }, null, 2)}\n`,
    )
    await seedUser()
    await expect(
      settingsRenderWriteCommand(
        flags({ user: true, write: true, yes: true }),
        shown().port,
        () => false,
      ),
    ).rejects.toThrow(/ONLY_HERE.*settings env import --user.*--drop-env ONLY_HERE/s)

    await settingsEnvImportCommand(flags({ user: true }), shown().port)
    await settingsRenderWriteCommand(
      flags({ user: true, write: true, yes: true }),
      shown().port,
      () => false,
    )
    expect(JSON.parse(readFileSync(settings, 'utf8')).env).toEqual({ ONLY_HERE: 'private' })

    await setDoc({
      scope: 'settings',
      subject: null,
      owner: OWNER,
      slug: 'settings',
      title: 'settings',
      body: serializeOwnedSettings({ permissions: {}, hooks: {}, envKeys: [] }),
      delivery: 'demand',
      reason: 'drop fixture',
      expectedRevision: getDoc('settings', null, 'settings', OWNER)!.revision!,
    })
    await settingsRenderWriteCommand(
      flags({ user: true, write: true, yes: true, 'drop-env': 'ONLY_HERE' }),
      shown().port,
      () => false,
    )
    expect(JSON.parse(readFileSync(settings, 'utf8')).env).toEqual({})
  })

  test('renders canonical plain values with selected secrets and owns both names', async () => {
    const settings = join(claude, 'settings.json')
    writeFileSync(
      settings,
      `${JSON.stringify({ env: { PLAIN: 'old', PRIVATE: 'old' }, permissions: {}, hooks: {} }, null, 2)}\n`,
    )
    writeFileSync(join(claude, 'settings.env'), 'PRIVATE="from-secrets-file"\n', { mode: 0o600 })
    await seedUser({ env: { PLAIN: 'canonical' }, envKeys: ['PRIVATE'] })

    await settingsRenderWriteCommand(
      flags({ user: true, write: true, yes: true }),
      shown().port,
      () => false,
    )

    expect(JSON.parse(readFileSync(settings, 'utf8')).env).toEqual({
      PLAIN: 'canonical',
      PRIVATE: 'from-secrets-file',
    })
  })

  test('render check compares canonical plain environment values without claiming their names', async () => {
    const settings = join(claude, 'settings.json')
    writeFileSync(
      settings,
      `${JSON.stringify({ env: { PLAIN: 'old' }, permissions: {}, hooks: {} }, null, 2)}\n`,
    )
    await seedUser({ env: { PLAIN: 'canonical' } })
    await settingsRenderWriteCommand(
      flags({ user: true, write: true, yes: true }),
      shown().port,
      () => false,
    )

    const current = shown()
    await settingsRenderCheckCommand(flags({ user: true, check: true }), current.port)
    expect(current.logs.join('\n')).toContain('drift: none')
    expect(current.logs.join('\n')).not.toContain('added env key PLAIN')
    expect(current.code()).toBe(0)

    const parsed = JSON.parse(readFileSync(settings, 'utf8')) as Record<string, unknown>
    writeFileSync(settings, `${JSON.stringify({ ...parsed, env: { PLAIN: 'stale' } }, null, 2)}\n`)
    const stale = shown()
    await settingsRenderCheckCommand(flags({ user: true, check: true }), stale.port)
    expect(stale.logs.join('\n')).toContain('changed plain env value PLAIN')
    expect(stale.logs.join('\n')).not.toContain('added env key PLAIN')
    expect(stale.code()).toBe(1)
  })
})

test('settings write and check agree on SSH asks, and adoption skips generated rules', async () => {
  const path = join(claude, 'settings.json')
  const sshDir = join(root, '.ssh')
  mkdirSync(sshDir)
  writeFileSync(
    join(sshDir, managedSshFiles.hosts),
    [
      hostsHeader,
      metadataLine('laptop', [
        { name: 'box', logins: [{ user: 'ops', kind: 'external', approval: 'ask' }] },
      ]),
      'Host box',
      '',
    ].join('\n'),
  )
  await seedUser()
  await settingsRenderWriteCommand(
    flags({ user: true, write: true, yes: true }),
    shown().port,
    () => false,
  )
  const ask = JSON.parse(readFileSync(path, 'utf8')).permissions.ask as string[]
  expect(ask).toContain('Bash(ssh ops@box)')
  const check = shown()
  await settingsRenderCheckCommand(flags({ user: true, check: true }), check.port)
  expect(check.code()).toBe(0)
  expect(check.logs.join('\n')).toContain('drift: none')

  const handWritten = 'Bash(git status)'
  writeFileSync(
    join(claude, 'settings.local.json'),
    JSON.stringify({ permissions: { ask: [...ask, handWritten] } }),
  )
  await settingsAdoptCommand(flags({ user: true, all: true }), [], shown().port)
  const stored = parseStoredOwnedSettings(getDoc('settings', null, 'settings', OWNER)!.body)
  expect(stored.permissions).toEqual({ ask: [handWritten] })
})

describe('settings adopt', () => {
  test('adds matching lists and leaves settings.local.json untouched', async () => {
    const local = join(claude, 'settings.local.json')
    const localText = `${JSON.stringify(
      {
        permissions: {
          allow: [`Bash(${PLATFORM_SLUG} run result *)`],
          ask: ['Bash(git status)'],
          deny: ['Read(.env)'],
        },
      },
      null,
      2,
    )}\n`
    writeFileSync(local, localText)
    await seedUser()
    const output = shown()
    await settingsAdoptCommand(flags({ user: true, all: true }), [], output.port)
    const stored = parseStoredOwnedSettings(getDoc('settings', null, 'settings', OWNER)!.body)
    expect(stored.permissions).toEqual({
      allow: [`Bash(${PLATFORM_SLUG} run result *)`],
      ask: ['Bash(git status)'],
      deny: ['Read(.env)'],
    })
    expect(readFileSync(local, 'utf8')).toBe(localText)
    expect(output.logs.join('\n')).toContain('adopted: 3')
  })

  test('does not create empty permission lists', async () => {
    const local = join(claude, 'settings.local.json')
    writeFileSync(local, JSON.stringify({ permissions: { allow: ['Bash(git status)'] } }))
    await seedUser()
    await settingsAdoptCommand(flags({ user: true, all: true }), [], shown().port)
    const stored = parseStoredOwnedSettings(getDoc('settings', null, 'settings', OWNER)!.body)
    expect(stored.permissions).toEqual({ allow: ['Bash(git status)'] })
  })
})

describe('worker settings apply refusals', () => {
  let priorRunId: string | undefined

  beforeEach(() => {
    priorRunId = process.env.BOTTEGA_RUN_ID
    process.env.BOTTEGA_RUN_ID = 'settings-apply-worker'
  })

  afterEach(() => {
    if (priorRunId === undefined) delete process.env.BOTTEGA_RUN_ID
    else process.env.BOTTEGA_RUN_ID = priorRunId
  })

  test('settings env-import allows an architect caller and refuses a worker caller', async () => {
    delete process.env.BOTTEGA_RUN_ID
    await seedUser()
    writeFileSync(join(claude, 'settings.json'), JSON.stringify({ env: { FIRST: 'private' } }))
    await settingsEnvImportCommand(flags({ user: true }), shown().port, () => false)
    expect(
      parseStoredOwnedSettings(getDoc('settings', null, 'settings', OWNER)!.body).envKeys,
    ).toEqual(['FIRST'])

    writeFileSync(
      join(claude, 'settings.json'),
      JSON.stringify({ env: { FIRST: 'private', SECOND: 'private' } }),
    )
    await expect(
      settingsEnvImportCommand(flags({ user: true }), shown().port, () => true),
    ).rejects.toThrow(
      `refusing settings env import from an orchestrator worker run\nrefusal: settings.env-import-from-worker\ncleared by: an operator must run ${PLATFORM_SLUG} machine settings env import --user`,
    )
  })

  test('settings render --write refuses a worker caller', async () => {
    await expect(
      settingsRenderWriteCommand(flags({ user: true, write: true, yes: true }), shown().port),
    ).rejects.toThrow(
      `refusing settings render --write from an orchestrator worker run\nrefusal: settings.render-write-from-worker\ncleared by: an operator must run ${PLATFORM_SLUG} machine settings render --write`,
    )
  })

  test('settings restore refuses a worker caller', () => {
    expect(() =>
      settingsRestoreCommand(flags({ user: true }), '/tmp/settings-backup', shown().port),
    ).toThrow(
      `refusing settings restore from an orchestrator worker run\nrefusal: settings.restore-from-worker\ncleared by: an operator must run ${PLATFORM_SLUG} machine settings restore`,
    )
  })

  test('settings adopt allows an architect caller and refuses a worker caller', async () => {
    delete process.env.BOTTEGA_RUN_ID
    await seedUser()
    const local = join(claude, 'settings.local.json')
    writeFileSync(local, JSON.stringify({ permissions: { allow: ['Bash(git status)'] } }))
    await settingsAdoptCommand(flags({ user: true, all: true }), [], shown().port)
    expect(
      parseStoredOwnedSettings(getDoc('settings', null, 'settings', OWNER)!.body).permissions,
    ).toEqual({ allow: ['Bash(git status)'] })

    writeFileSync(
      local,
      JSON.stringify({ permissions: { allow: ['Bash(git status)', 'Bash(git diff)'] } }),
    )
    process.env.BOTTEGA_RUN_ID = 'settings-apply-worker'
    await expect(
      settingsAdoptCommand(flags({ user: true, all: true }), [], shown().port),
    ).rejects.toThrow('refusing document store write from an orchestrator worker run')
  })
})

describe('real user home write authority', () => {
  test('settings env import --user refuses outside the registered main checkout', async () => {
    process.env.HOME = '/operator'
    await expect(settingsEnvImportCommand(flags({ user: true }), shown().port)).rejects.toThrow(
      'refusing machine settings env import --user from installation',
    )
  })

  test('settings render --write --user refuses outside the registered main checkout', async () => {
    process.env.HOME = '/operator'
    await expect(
      settingsRenderWriteCommand(
        flags({ user: true, write: true, yes: true }),
        shown().port,
        () => false,
      ),
    ).rejects.toThrow('refusing machine settings render --write --user from installation')
  })

  test('settings restore --user refuses outside the registered main checkout before writing', () => {
    process.env.HOME = '/operator'
    expect(() =>
      settingsRestoreCommand(
        flags({ user: true }),
        '/tmp/settings-backup-that-does-not-exist',
        shown().port,
        () => false,
      ),
    ).toThrow('refusing machine settings restore --user from installation')
  })
})
