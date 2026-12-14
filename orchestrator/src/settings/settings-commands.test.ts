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
import { installRecordSessionRunner } from '../../test/fixtures/record-session.ts'
import { db } from '../database/db.ts'
import { setDoc, signedInDocOwner } from '../doc/docs.ts'
import { upsertProject } from '../project/projects.ts'
import { rememberHostedRecord } from '../record/install-binding-write.ts'
import { serializeOwnedSettings } from './settings.ts'
import {
  settingsImportCommand,
  settingsPermissionCommand,
  settingsRenderCheckCommand,
} from './settings-commands.ts'

const roots: string[] = []
const priorHome = process.env.HOME
const priorApiUrl = process.env.BOTTEGA_RECORD_API_URL
afterEach(() => {
  if (priorHome === undefined) delete process.env.HOME
  else process.env.HOME = priorHome
  if (priorApiUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
  else process.env.BOTTEGA_RECORD_API_URL = priorApiUrl
  installRecordSessionRunner(null)
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixtureProject(name: string) {
  const root = mkdtempSync(join(tmpdir(), `settings-${name}-`))
  roots.push(root)
  process.env.HOME = root
  mkdirSync(join(root, '.claude'), { recursive: true })
  writeFileSync(
    join(root, '.claude', 'settings.json'),
    `${JSON.stringify(
      {
        env: { SECRET: 'no' },
        permissions: { allow: [`Bash(${PLATFORM_SLUG} run result *)`] },
        hooks: { PreToolUse: [{ matcher: 'Bash' }] },
      },
      null,
      2,
    )}\n`,
  )
  writeFileSync(
    join(root, '.claude', 'settings.local.json'),
    `${JSON.stringify({ permissions: { allow: [`Bash(${PLATFORM_SLUG} question inbox*)`], ask: ['Bash(git *)'] } }, null, 2)}\n`,
  )
  upsertProject({
    recordId: newRecordId(),
    name,
    path: root,
    stack: null,
    canon: true,
    settings: { managedContext: true },
  })
  return root
}

function presentation() {
  const logs: string[] = []
  let code = 0
  return {
    logs,
    cwd: () => '',
    flags: (extra: Record<string, string | boolean> = {}) => {
      const values = new Map<string, string | boolean>(Object.entries(extra))
      return {
        has: (name: string) => values.get(name) === true || typeof values.get(name) === 'string',
        flag: (name: string) => {
          const value = values.get(name)
          return typeof value === 'string' ? value : undefined
        },
      }
    },
    port: (cwd: string) => ({
      log: (...parts: unknown[]) => logs.push(parts.join(' ')),
      cwd: () => cwd,
      exitCode: (next: number) => {
        code = next
      },
    }),
    code: () => code,
  }
}

describe('settings import', () => {
  test('a bound install without an endpoint refuses a user write before identity side effects', async () => {
    const root = fixtureProject('bound-user')
    delete process.env.BOTTEGA_RECORD_API_URL
    rememberHostedRecord()
    db()
      .query("UPDATE record_install_binding SET record_origin='https://staging.example.test'")
      .run()

    let keychainCalls = 0
    installRecordSessionRunner(() => {
      keychainCalls += 1
      throw new Error('unexpected keychain access')
    })
    const apiCalls: string[] = []
    const client = createMemoryRecordApiClient()
    installRecordApiClient({
      ...client,
      whoami: async () => {
        apiCalls.push('whoami')
        throw new Error('unexpected hosted identity lookup')
      },
      upsertDoc: async (input, destination) => {
        apiCalls.push('upsertDoc')
        return client.upsertDoc(input, destination)
      },
    })
    const metadataBefore = db()
      .query<{ key: string; value: string }, []>('SELECT key, value FROM schema_meta ORDER BY key')
      .all()

    await expect(
      settingsImportCommand(presentation().flags({ user: true }), presentation().port(root)),
    ).rejects.toThrow('record use https://staging.example.test')

    expect(keychainCalls).toBe(0)
    expect(apiCalls).toEqual([])
    expect(
      db()
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM doc WHERE scope='settings'")
        .get()?.count,
    ).toBe(0)
    expect(
      db()
        .query<{ key: string; value: string }, []>(
          'SELECT key, value FROM schema_meta ORDER BY key',
        )
        .all(),
    ).toEqual(metadataBefore)
  })

  test('extracts only owned keys into the store', async () => {
    const root = fixtureProject('alpha')
    const settingsPath = join(root, '.claude', 'settings.json')
    const source = readFileSync(settingsPath, 'utf8')
    writeFileSync(
      settingsPath,
      source.replace('  "permissions":', '  "options": {"anything":  1},\n  "permissions":'),
    )
    const shown = presentation()
    await settingsImportCommand(shown.flags({ project: 'alpha', 'dry-run': true }), {
      ...shown.port(root),
    })
    expect(shown.logs.join('\n')).toContain('permissions.allow: 1')
    expect(shown.logs.join('\n')).toContain('adoption')
    expect(shown.logs.join('\n')).toContain(`Bash(${PLATFORM_SLUG} question inbox*)`)
    expect(shown.logs.join('\n')).not.toContain('SECRET')
    expect(getDoc('settings', 'alpha', 'settings')).toBeNull()

    await settingsImportCommand(shown.flags({ project: 'alpha' }), shown.port(root))
    const stored = getDoc('settings', 'alpha', 'settings')
    expect(stored?.body).toBe(
      serializeOwnedSettings({
        permissions: { allow: [`Bash(${PLATFORM_SLUG} run result *)`] },
        hooks: { PreToolUse: [{ matcher: 'Bash' }] },
      }),
    )
    expect(stored?.body).not.toContain('SECRET')
    expect(stored?.body).not.toContain('options')
    expect(stored?.delivery).toBe('demand')
    await expect(
      setDoc({
        scope: 'settings',
        subject: 'alpha',
        slug: 'settings',
        title: 'settings',
        body: JSON.stringify({ permissions: {}, hooks: {}, env: { X: '1' } }),
        reason: 'reject extra keys',
        expectedRevision: stored!.revision!,
      }),
    ).rejects.toThrow(/unknown or missing/)
  })

  test('bootstraps only when the store has no row', async () => {
    const root = fixtureProject('beta')
    await settingsImportCommand(
      {
        has: (name) => name === 'project',
        flag: (name) => (name === 'project' ? 'beta' : undefined),
      },
      presentation().port(root),
    )
    const shown = presentation()
    await settingsImportCommand(
      {
        has: (name) => name === 'project' || name === 'dry-run',
        flag: (name) => (name === 'project' ? 'beta' : undefined),
      },
      shown.port(root),
    )
    expect(shown.logs.join('\n')).toContain('already exists')
    expect(shown.code()).toBe(1)
  })

  test('refuses an unparseable file', async () => {
    const root = fixtureProject('gamma')
    writeFileSync(join(root, '.claude', 'settings.json'), '{')
    await expect(
      settingsImportCommand(
        {
          has: (name) => name === 'project',
          flag: (name) => (name === 'project' ? 'gamma' : undefined),
        },
        presentation().port(root),
      ),
    ).rejects.toThrow(/cannot parse JSON/)
  })

  test('refuses a sentinel credential in a hook command and never prints it', async () => {
    const root = fixtureProject('secret-hook')
    const credential = ['Bearer ', 'z'.repeat(24)].join('')
    const command = `curl -H "Authorization: ${credential}" https://example.invalid`
    writeFileSync(
      join(root, '.claude', 'settings.json'),
      `${JSON.stringify(
        {
          permissions: { allow: [`Bash(${PLATFORM_SLUG} run result *)`] },
          hooks: {
            PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }],
          },
        },
        null,
        2,
      )}\n`,
    )
    const shown = presentation()
    await expect(
      settingsImportCommand(shown.flags({ project: 'secret-hook' }), shown.port(root)),
    ).rejects.toThrow(/secret-shaped material at hooks\.PreToolUse\[0\]\.hooks\[0\]\.command/)
    const output = shown.logs.join('\n')
    expect(output).not.toContain(credential)
    expect(output).not.toContain(command)
    expect(getDoc('settings', 'secret-hook', 'settings')).toBeNull()
  })

  test('imports a clean hook command', async () => {
    const root = fixtureProject('clean-hook')
    writeFileSync(
      join(root, '.claude', 'settings.json'),
      `${JSON.stringify(
        {
          permissions: { allow: [`Bash(${PLATFORM_SLUG} run result *)`] },
          hooks: {
            PreToolUse: [
              {
                matcher: 'Bash',
                hooks: [{ type: 'command', command: `${PLATFORM_SLUG} note new` }],
              },
            ],
          },
        },
        null,
        2,
      )}\n`,
    )
    await settingsImportCommand(shownFlags('clean-hook'), presentation().port(root))
    const stored = getDoc('settings', 'clean-hook', 'settings')
    expect(stored?.body).toContain(`${PLATFORM_SLUG} note new`)
    expect(stored?.body).not.toContain('SECRET')
  })
})

describe('settings render --check', () => {
  test('json reports drift and every missing per-machine environment name', async () => {
    const root = fixtureProject('missing-user-environment')
    const owner = await signedInDocOwner()
    await setDoc({
      scope: 'settings',
      subject: null,
      owner,
      slug: 'settings',
      title: 'settings',
      body: serializeOwnedSettings({
        permissions: { allow: [`Bash(${PLATFORM_SLUG} run diff *)`] },
        hooks: {},
        envKeys: ['MISSING_A', 'MISSING_B'],
      }),
      reason: 'seed missing user environment',
    })
    const shown = presentation()

    await settingsRenderCheckCommand(
      shown.flags({ user: true, check: true, json: true }),
      shown.port(root),
    )

    const output = shown.logs.join('\n')
    const parsed = JSON.parse(output)
    expect(parsed.drifted).toBe(true)
    expect(parsed.drift).toBeDefined()
    expect(parsed.missingEnvironment).toEqual(['MISSING_A', 'MISSING_B'])
    expect(output).not.toContain('"SECRET":"no"')
    expect(shown.code()).toBe(1)
  })

  test('json output redacts hook command text behind its fingerprint', async () => {
    const root = fixtureProject('json-redaction')
    const sentinel = 'DO_NOT_PRINT_THIS_HOOK_COMMAND'
    await setDoc({
      scope: 'settings',
      subject: 'json-redaction',
      slug: 'settings',
      title: 'settings',
      body: serializeOwnedSettings({
        permissions: { allow: [`Bash(${PLATFORM_SLUG} run result *)`] },
        hooks: {
          PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: sentinel }] }],
        },
      }),
      reason: 'seed json redaction',
    })
    const shown = presentation()
    await settingsRenderCheckCommand(
      shown.flags({ project: 'json-redaction', check: true, json: true }),
      shown.port(root),
    )
    const output = shown.logs.join('\n')
    const parsed = JSON.parse(output)
    expect(output).not.toContain(sentinel)
    expect(parsed.settings.hooks[0]).toEqual(
      expect.objectContaining({ event: 'PreToolUse', matcher: 'Bash' }),
    )
    expect(parsed.settings.hooks[0].fingerprint).toMatch(/^[0-9a-f]{12}$/)
  })

  test('reports drift both ways', async () => {
    const root = fixtureProject('delta')
    await setDoc({
      scope: 'settings',
      subject: 'delta',
      slug: 'settings',
      title: 'settings',
      body: serializeOwnedSettings({
        permissions: {
          allow: [`Bash(${PLATFORM_SLUG} run result *)`, `Bash(${PLATFORM_SLUG} run diff *)`],
        },
        hooks: {},
        autoMode: { allow: ['$defaults', 'Bash(docker compose *)'] },
      }),
      reason: 'seed store',
    })
    const shown = presentation()
    await settingsRenderCheckCommand(
      {
        has: (name) => name === 'project' || name === 'check',
        flag: (name) => (name === 'project' ? 'delta' : undefined),
      },
      shown.port(root),
    )
    const text = shown.logs.join('\n')
    expect(text).toContain(`removed allow Bash(${PLATFORM_SLUG} run diff *)`)
    expect(text).toContain('removed autoMode.allow $defaults')
    expect(text).toContain('removed autoMode.allow Bash(docker compose *)')
    expect(text).toContain('added hook PreToolUse')
    expect(text).not.toContain('"matcher"')
    expect(shown.code()).toBe(1)
  })

  test('a defaultMode-only difference is drift', async () => {
    const root = fixtureProject('default-mode')
    await setDoc({
      scope: 'settings',
      subject: 'default-mode',
      slug: 'settings',
      title: 'settings',
      body: serializeOwnedSettings({
        permissions: { allow: [`Bash(${PLATFORM_SLUG} run result *)`], defaultMode: 'acceptEdits' },
        hooks: { PreToolUse: [{ matcher: 'Bash' }] },
      }),
      reason: 'seed store',
    })
    const shown = presentation()
    await settingsRenderCheckCommand(
      shown.flags({ project: 'default-mode', check: true }),
      shown.port(root),
    )
    expect(shown.logs.join('\n')).not.toContain('drift: none')
    expect(shown.logs.join('\n')).toContain('owned settings structure differs')
    expect(shown.code()).toBe(1)
  })

  test('a file-only additionalDirectories is drift', async () => {
    const root = fixtureProject('extra-dirs')
    writeFileSync(
      join(root, '.claude', 'settings.json'),
      `${JSON.stringify(
        {
          permissions: {
            allow: [`Bash(${PLATFORM_SLUG} run result *)`],
            additionalDirectories: ['src'],
          },
          hooks: { PreToolUse: [{ matcher: 'Bash' }] },
        },
        null,
        2,
      )}\n`,
    )
    await setDoc({
      scope: 'settings',
      subject: 'extra-dirs',
      slug: 'settings',
      title: 'settings',
      body: serializeOwnedSettings({
        permissions: { allow: [`Bash(${PLATFORM_SLUG} run result *)`] },
        hooks: { PreToolUse: [{ matcher: 'Bash' }] },
      }),
      reason: 'seed store',
    })
    const shown = presentation()
    await settingsRenderCheckCommand(
      shown.flags({ project: 'extra-dirs', check: true }),
      shown.port(root),
    )
    expect(shown.logs.join('\n')).not.toContain('drift: none')
    expect(shown.logs.join('\n')).toContain('owned settings structure differs')
    expect(shown.code()).toBe(1)
  })

  test('hooks that differ only in key order are not drift', async () => {
    const root = fixtureProject('hook-order')
    const hook = { matcher: 'Bash', type: 'command', command: `${PLATFORM_SLUG} note new` }
    writeFileSync(
      join(root, '.claude', 'settings.json'),
      `${JSON.stringify(
        {
          permissions: { allow: [`Bash(${PLATFORM_SLUG} run result *)`] },
          hooks: { PreToolUse: [hook] },
        },
        null,
        2,
      )}\n`,
    )
    await setDoc({
      scope: 'settings',
      subject: 'hook-order',
      slug: 'settings',
      title: 'settings',
      body: serializeOwnedSettings({
        permissions: { allow: [`Bash(${PLATFORM_SLUG} run result *)`] },
        hooks: {
          PreToolUse: [{ type: 'command', command: `${PLATFORM_SLUG} note new`, matcher: 'Bash' }],
        },
      }),
      reason: 'seed store',
    })
    const shown = presentation()
    await settingsRenderCheckCommand(
      shown.flags({ project: 'hook-order', check: true }),
      shown.port(root),
    )
    expect(shown.logs.join('\n')).toContain('drift: none')
    expect(shown.logs.join('\n')).not.toContain(`${PLATFORM_SLUG} note new`)
    expect(shown.code()).toBe(0)
  })

  test('a stored Override rule the file cannot carry is not drift in text or JSON output', async () => {
    const root = fixtureProject('override-no-drift')
    // The file a render writes: the Override rules are gone and the emptied list stays an empty list.
    writeFileSync(
      join(root, '.claude', 'settings.json'),
      `${JSON.stringify(
        {
          env: { SECRET: 'no' },
          permissions: { allow: [`Bash(${PLATFORM_SLUG} run result *)`], ask: [] },
          hooks: { PreToolUse: [{ matcher: 'Bash' }] },
        },
        null,
        2,
      )}\n`,
    )
    await setDoc({
      scope: 'settings',
      subject: 'override-no-drift',
      slug: 'settings',
      title: 'settings',
      body: serializeOwnedSettings({
        permissions: {
          allow: [`Bash(${PLATFORM_SLUG} run result *)`, 'Override(doc.word-limit)'],
          ask: ['Override(agent.capacity-loss)'],
        },
        hooks: { PreToolUse: [{ matcher: 'Bash' }] },
      }),
      reason: 'seed store',
    })
    const text = presentation()
    await settingsRenderCheckCommand(
      text.flags({ project: 'override-no-drift', check: true }),
      text.port(root),
    )
    expect(text.logs.join('\n')).toContain('drift: none')
    expect(text.code()).toBe(0)

    const json = presentation()
    await settingsRenderCheckCommand(
      json.flags({ project: 'override-no-drift', check: true, json: true }),
      json.port(root),
    )
    expect(JSON.parse(json.logs[0]!)).toMatchObject({ drifted: false })
    expect(json.code()).toBe(0)
  })

  test('stored options are not harness-file drift in text or JSON output', async () => {
    const root = fixtureProject('options-no-drift')
    await setDoc({
      scope: 'settings',
      subject: 'options-no-drift',
      slug: 'settings',
      title: 'settings',
      body: serializeOwnedSettings({
        permissions: { allow: [`Bash(${PLATFORM_SLUG} run result *)`] },
        hooks: { PreToolUse: [{ matcher: 'Bash' }] },
        options: { subagentHooks: 'on' },
      }),
      reason: 'seed store',
    })
    const text = presentation()
    await settingsRenderCheckCommand(
      text.flags({ project: 'options-no-drift', check: true }),
      text.port(root),
    )
    expect(text.logs.join('\n')).toContain('drift: none')
    expect(text.code()).toBe(0)

    const json = presentation()
    await settingsRenderCheckCommand(
      json.flags({ project: 'options-no-drift', check: true, json: true }),
      json.port(root),
    )
    expect(JSON.parse(json.logs[0]!)).toMatchObject({ drifted: false })
    expect(json.code()).toBe(0)
  })

  test('drift output fingerprints hooks and never prints commands', async () => {
    const root = fixtureProject('hook-print')
    const command = `${PLATFORM_SLUG} note new`
    writeFileSync(
      join(root, '.claude', 'settings.json'),
      `${JSON.stringify(
        {
          permissions: { allow: [`Bash(${PLATFORM_SLUG} run result *)`] },
          hooks: {
            PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }],
          },
        },
        null,
        2,
      )}\n`,
    )
    await setDoc({
      scope: 'settings',
      subject: 'hook-print',
      slug: 'settings',
      title: 'settings',
      body: serializeOwnedSettings({
        permissions: { allow: [`Bash(${PLATFORM_SLUG} run result *)`] },
        hooks: {
          SessionStart: [
            { matcher: '*', hooks: [{ type: 'command', command: `${PLATFORM_SLUG} task` }] },
          ],
        },
      }),
      reason: 'seed store',
    })
    const shown = presentation()
    await settingsRenderCheckCommand(
      shown.flags({ project: 'hook-print', check: true }),
      shown.port(root),
    )
    const text = shown.logs.join('\n')
    expect(text).toMatch(/added hook PreToolUse Bash [0-9a-f]{12}/)
    expect(text).toMatch(/removed hook SessionStart \* [0-9a-f]{12}/)
    expect(text).not.toContain(command)
    expect(text).not.toContain(`${PLATFORM_SLUG} task`)
    expect(shown.code()).toBe(1)
  })
})

function shownFlags(project: string) {
  return {
    has: (name: string) => name === 'project',
    flag: (name: string) => (name === 'project' ? project : undefined),
  }
}

function urlUserinfoSentinel() {
  return ['https://user', ':pass@', 'host.example'].join('')
}

test('setDoc refuses a sentinel before any hosted call or local row', async () => {
  fixtureProject('setdoc-secret')
  const captured: unknown[] = []
  const inner = createMemoryRecordApiClient()
  installRecordApiClient({
    ...inner,
    upsertDoc: async (input, destination) => {
      captured.push(input)
      return inner.upsertDoc(input, destination)
    },
  })
  const sentinel = urlUserinfoSentinel()
  await expect(
    setDoc({
      scope: 'settings',
      subject: 'setdoc-secret',
      slug: 'settings',
      title: 'settings',
      body: serializeOwnedSettings({ permissions: { allow: [sentinel] }, hooks: {} }),
      reason: 'inject sentinel',
    }),
  ).rejects.toThrow(/secret-shaped material at permissions\.allow\[0\]/)
  expect(captured).toEqual([])
  expect(getDoc('settings', 'setdoc-secret', 'settings')).toBeNull()
})

test('render drift containing a sentinel rule prints no sentinel', async () => {
  const root = fixtureProject('drift-secret')
  const sentinel = urlUserinfoSentinel()
  writeFileSync(
    join(root, '.claude', 'settings.json'),
    `${JSON.stringify(
      {
        permissions: { allow: [sentinel] },
        hooks: { PreToolUse: [{ matcher: 'Bash' }] },
      },
      null,
      2,
    )}\n`,
  )
  await setDoc({
    scope: 'settings',
    subject: 'drift-secret',
    slug: 'settings',
    title: 'settings',
    body: serializeOwnedSettings({
      permissions: { allow: [`Bash(${PLATFORM_SLUG} run result *)`] },
      hooks: { PreToolUse: [{ matcher: 'Bash' }] },
    }),
    reason: 'seed store',
  })
  const shown = presentation()
  await settingsRenderCheckCommand(
    shown.flags({ project: 'drift-secret', check: true }),
    shown.port(root),
  )
  const text = shown.logs.join('\n')
  expect(text).toMatch(/permissions\.allow\[0\] [0-9a-f]{12} secret-shaped/)
  expect(text).not.toContain(sentinel)
  expect(shown.code()).toBe(1)
})

test('adoption output containing a sentinel prints no sentinel', async () => {
  const root = fixtureProject('adopt-secret')
  const sentinel = urlUserinfoSentinel()
  writeFileSync(
    join(root, '.claude', 'settings.local.json'),
    `${JSON.stringify({ permissions: { allow: [sentinel] } }, null, 2)}\n`,
  )
  const shown = presentation()
  await settingsImportCommand(shown.flags({ project: 'adopt-secret', 'dry-run': true }), {
    ...shown.port(root),
  })
  const text = shown.logs.join('\n')
  expect(text).toMatch(/permissions\.allow\[0\] [0-9a-f]{12} secret-shaped/)
  expect(text).not.toContain(sentinel)
  expect(getDoc('settings', 'adopt-secret', 'settings')).toBeNull()
})

describe('settings permission', () => {
  test('refuses a future auto-mode key without changing the row', async () => {
    fixtureProject('permission-future-auto-mode')
    const seeded = await setDoc({
      scope: 'settings',
      subject: 'permission-future-auto-mode',
      slug: 'settings',
      title: 'settings',
      body: serializeOwnedSettings({ permissions: {}, hooks: {} }),
      delivery: 'demand',
      reason: 'seed settings',
    })
    const futureBody = JSON.stringify({
      permissions: {},
      hooks: {},
      autoMode: { allow: [], futureList: ['x'] },
      env: {},
      envKeys: [],
    })
    db()
      .query("UPDATE doc SET body=? WHERE scope='settings' AND subject=? AND slug='settings'")
      .run(futureBody, 'permission-future-auto-mode')

    await expect(
      settingsPermissionCommand(
        presentation().flags({
          project: 'permission-future-auto-mode',
          list: 'allow',
          rule: 'Bash(git *)',
          expect: seeded.revision!,
        }),
        'add',
      ),
    ).rejects.toThrow(new RegExp(`autoMode\\.futureList.*upgrade ${PLATFORM_NAME}`, 's'))
    expect(getDoc('settings', 'permission-future-auto-mode', 'settings')?.body).toBe(futureBody)
  })

  test('preserves options through an edit', async () => {
    fixtureProject('permission-options')
    const options = { subagentHooks: 'on' as const }
    const seeded = await setDoc({
      scope: 'settings',
      subject: 'permission-options',
      slug: 'settings',
      title: 'settings',
      body: serializeOwnedSettings({ permissions: {}, hooks: {}, options }),
      delivery: 'demand',
      reason: 'seed settings',
    })

    await settingsPermissionCommand(
      presentation().flags({
        project: 'permission-options',
        list: 'allow',
        rule: 'Bash(git *)',
        expect: seeded.revision!,
      }),
      'add',
    )

    const body = getDoc('settings', 'permission-options', 'settings')!.body
    expect(JSON.stringify(JSON.parse(body).options)).toBe(JSON.stringify(options))
  })

  test('refuses unknown and unmanaged projects', async () => {
    const shown = presentation()
    await expect(
      settingsPermissionCommand(
        shown.flags({
          project: 'missing',
          list: 'allow',
          rule: 'Bash(orch *)',
          expect: 'revision-1',
        }),
        'add',
      ),
    ).rejects.toThrow('unknown project "missing"')

    const root = fixtureProject('unmanaged-permissions')
    upsertProject({
      recordId: newRecordId(),
      name: 'unmanaged-permissions',
      path: root,
      stack: null,
      canon: true,
      settings: { managedContext: false },
    })
    await expect(
      settingsPermissionCommand(
        shown.flags({
          project: 'unmanaged-permissions',
          list: 'allow',
          rule: 'Bash(orch *)',
          expect: 'revision-1',
        }),
        'add',
      ),
    ).rejects.toThrow('does not have managedContext on')
  })

  test('requires a revision and refuses remove when the row is missing', async () => {
    const root = fixtureProject('permission-missing')
    const shown = presentation()
    await expect(
      settingsPermissionCommand(
        shown.flags({
          project: 'permission-missing',
          list: 'allow',
          rule: 'Bash(orch *)',
        }),
        'add',
      ),
    ).rejects.toThrow('--expect is required')
    await expect(
      settingsPermissionCommand(
        shown.flags({
          project: 'permission-missing',
          list: 'allow',
          rule: 'Bash(orch *)',
          expect: 'revision-1',
        }),
        'remove',
      ),
    ).rejects.toThrow('no settings row for permission-missing')
    expect(getDoc('settings', 'permission-missing', 'settings')).toBeNull()
    expect(root).toBeTruthy()
  })

  test('add is idempotent and an absent remove writes no revision', async () => {
    fixtureProject('permission-idempotent')
    const seeded = await setDoc({
      scope: 'settings',
      subject: 'permission-idempotent',
      slug: 'settings',
      title: 'settings',
      body: serializeOwnedSettings({
        permissions: { allow: ['Bash(orch *)'] },
        hooks: {},
      }),
      delivery: 'demand',
      reason: 'seed settings',
    })
    const shown = presentation()
    const input = {
      project: 'permission-idempotent',
      list: 'allow',
      rule: 'Bash(orch *)',
      expect: seeded.revision!,
    }
    const duplicate = await settingsPermissionCommand(shown.flags(input), 'add')
    expect(duplicate).toMatchObject({ changed: false, message: 'already present' })
    expect(getDoc('settings', 'permission-idempotent', 'settings')?.revision).toBe(seeded.revision)

    const absent = await settingsPermissionCommand(
      shown.flags({ ...input, rule: 'Bash(git *)' }),
      'remove',
    )
    expect(absent).toMatchObject({ changed: false, message: 'rule is absent' })
    expect(getDoc('settings', 'permission-idempotent', 'settings')?.revision).toBe(seeded.revision)

    const added = await settingsPermissionCommand(
      shown.flags({ ...input, rule: 'Bash(git *)', reason: 'allow git' }),
      'add',
    )
    expect(added).toMatchObject({ changed: true, counts: { allow: 2, ask: 0, deny: 0 } })
    expect(added.revision).not.toBe(seeded.revision)
  })
})

describe('worker settings command refusals', () => {
  let priorRunId: string | undefined

  beforeEach(() => {
    priorRunId = process.env.BOTTEGA_RUN_ID
    process.env.BOTTEGA_RUN_ID = 'settings-worker'
  })

  afterEach(() => {
    if (priorRunId === undefined) delete process.env.BOTTEGA_RUN_ID
    else process.env.BOTTEGA_RUN_ID = priorRunId
  })

  test('settings import allows an architect caller and refuses a worker caller', async () => {
    const allowedRoot = fixtureProject('import-architect')
    delete process.env.BOTTEGA_RUN_ID
    await settingsImportCommand(
      presentation().flags({ project: 'import-architect' }),
      presentation().port(allowedRoot),
    )
    expect(getDoc('settings', 'import-architect', 'settings')).not.toBeNull()

    process.env.BOTTEGA_RUN_ID = 'settings-worker'
    const refusedRoot = fixtureProject('import-worker')
    await expect(
      settingsImportCommand(
        presentation().flags({ project: 'import-worker' }),
        presentation().port(refusedRoot),
      ),
    ).rejects.toThrow('refusing document store write from an orchestrator worker run')
    expect(getDoc('settings', 'import-worker', 'settings')).toBeNull()
  })

  test.each(['add', 'remove'] as const)(
    'settings permission %s allows an architect caller and refuses a worker caller',
    async (operation) => {
      const architect = `permission-${operation}-architect`
      const worker = `permission-${operation}-worker`
      fixtureProject(architect)
      fixtureProject(worker)
      delete process.env.BOTTEGA_RUN_ID
      const architectDoc = await setDoc({
        scope: 'settings',
        subject: architect,
        slug: 'settings',
        title: 'settings',
        body: serializeOwnedSettings({
          permissions: { allow: operation === 'remove' ? ['Bash(git status)'] : [] },
          hooks: {},
        }),
        delivery: 'demand',
        reason: 'fixture',
      })
      const workerDoc = await setDoc({
        scope: 'settings',
        subject: worker,
        slug: 'settings',
        title: 'settings',
        body: serializeOwnedSettings({
          permissions: { allow: operation === 'remove' ? ['Bash(git status)'] : [] },
          hooks: {},
        }),
        delivery: 'demand',
        reason: 'fixture',
      })
      const rule = 'Bash(git status)'
      await settingsPermissionCommand(
        presentation().flags({
          project: architect,
          list: 'allow',
          rule,
          expect: architectDoc.revision!,
        }),
        operation,
      )

      process.env.BOTTEGA_RUN_ID = 'settings-worker'
      await expect(
        settingsPermissionCommand(
          presentation().flags({
            project: worker,
            list: 'allow',
            rule,
            expect: workerDoc.revision!,
          }),
          operation,
        ),
      ).rejects.toThrow('refusing document store write from an orchestrator worker run')
    },
  )
})
