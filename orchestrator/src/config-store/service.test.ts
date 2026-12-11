import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type ConfigValue,
  type ConfigValueRecordClient,
  ConfigValueRecordClientError,
  createConfigValueRecordClient,
} from './record-client.ts'
import { type ConfigStoreDeps, createConfigStore } from './service.ts'

function fixture(options: { failOpen?: boolean } = {}) {
  const rows: Array<ConfigValue & { ownerSpaceId: string }> = []
  let next = 0
  const record = {
    list: async (filters: { path?: string }, destination: { destinationSpaceId: string }) =>
      rows
        .filter(
          (row) =>
            row.ownerSpaceId === destination.destinationSpaceId &&
            (!filters.path || row.path === filters.path),
        )
        .map(({ ownerSpaceId: _owner, ...row }) => row),
    get: async (
      address: {
        path: string
        scope: string
        projectId: string | null
        mode: string
        environment: string
      },
      destination: { destinationSpaceId: string },
    ) => {
      const found = rows.find(
        (row) =>
          row.ownerSpaceId === destination.destinationSpaceId &&
          row.path === address.path &&
          row.scope === address.scope &&
          row.projectId === address.projectId &&
          row.mode === address.mode &&
          row.environment === address.environment,
      )
      if (!found) throw new ConfigValueRecordClientError(404, 'config value not found')
      const { ownerSpaceId: _owner, ...row } = found
      return row
    },
    put: async (
      value: Omit<ConfigValue, 'id' | 'rowVersion' | 'updatedAt'> & {
        expectedRowVersion: number | null
      },
      destination: { destinationSpaceId: string },
    ) => {
      const existing = rows.find(
        (row) =>
          row.ownerSpaceId === destination.destinationSpaceId &&
          row.path === value.path &&
          row.scope === value.scope &&
          row.projectId === value.projectId &&
          row.mode === value.mode &&
          row.environment === value.environment,
      )
      const written = {
        ...value,
        id: existing?.id ?? crypto.randomUUID(),
        rowVersion: (existing?.rowVersion ?? 0) + 1,
        updatedAt: new Date(0).toISOString(),
        reachSpaceIds: value.reachSpaceIds ?? null,
        dekId: value.dekId ?? null,
        hint: value.hint ?? null,
        ownerSpaceId: destination.destinationSpaceId,
      } as ConfigValue & { ownerSpaceId: string }
      if (existing) rows.splice(rows.indexOf(existing), 1, written)
      else rows.push(written)
      const { ownerSpaceId: _owner, ...result } = written
      return result
    },
    delete: async (
      address: {
        path: string
        scope: string
        projectId: string | null
        mode: string
        environment: string
      },
      destination: { destinationSpaceId: string },
    ) => {
      const index = rows.findIndex(
        (row) =>
          row.ownerSpaceId === destination.destinationSpaceId &&
          row.path === address.path &&
          row.scope === address.scope &&
          row.projectId === address.projectId &&
          row.mode === address.mode &&
          row.environment === address.environment,
      )
      if (index >= 0) rows.splice(index, 1)
      return { deleted: true as const }
    },
  } as unknown as ConfigValueRecordClient
  const deps: ConfigStoreDeps = {
    record,
    identity: async () => ({ userId: 'user', personalSpaceId: 'personal-space' }),
    readCredentialPreferences: async () => [],
    crypto: {
      seal: async ({ value }) => ({
        envelope: `sealed:${value}`,
        dekId: crypto.randomUUID(),
        hint: 'fixt…text',
      }),
      open: async ({ row }) => {
        if (options.failOpen) throw new Error('cannot open')
        next += 1
        return row.envelope?.replace(/^sealed:/, '') ?? `fixture-${next}`
      },
    },
  }
  return { store: createConfigStore(deps), rows }
}

const project = (id: string | null = 'project-id', spaceId = 'project-space') => ({
  id,
  spaceId,
  destinationSpaceId: spaceId,
})

const accountProject = () => ({
  id: null,
  spaceId: 'project-space',
  destinationSpaceId: 'personal-space',
})

async function resolvedValue(
  store: ReturnType<typeof createConfigStore>,
  path: string,
  target = project(),
) {
  return store.runWithConfig(
    [path],
    target,
    {},
    {},
    async (environment) => Object.values(environment)[0],
  )
}

test('exact comparison returns absent, equal, and different without exposing plain or secret values', async () => {
  const { store } = fixture()
  const target = project()
  const plain = {
    path: 'fixture/url',
    type: 'url' as const,
    value: 'https://example.test',
    project: target,
    scope: 'shared' as const,
  }
  const secret = {
    path: 'fixture/token',
    type: 'token' as const,
    value: 'fixture-secret',
    project: target,
    scope: 'personal' as const,
  }
  expect(await store.compareConfigValue(plain)).toBe('absent')
  await store.setConfig(plain)
  await store.setConfig(secret)
  expect(await store.compareConfigValue(plain)).toBe('equal')
  expect(await store.compareConfigValue({ ...plain, value: 'https://different.test' })).toBe(
    'different',
  )
  expect(await store.compareConfigValue(secret)).toBe('equal')
  expect(await store.compareConfigValue({ ...secret, value: 'different-secret' })).toBe('different')
  expect(await store.compareConfigValue({ ...plain, type: 'text' })).toBe('different')
  expect(await store.compareConfigValue({ ...secret, type: 'password' })).toBe('different')

  const account = {
    path: 'fixture/account/token',
    type: 'token' as const,
    value: 'account-secret',
    project: accountProject(),
    scope: 'personal' as const,
    account: true,
    reachSpaceIds: ['project-space'],
  }
  await store.setConfig(account)
  expect(await store.compareConfigValue({ ...account, reachSpaceIds: ['other-space'] })).toBe(
    'different',
  )
})

test('the real record client classifies a missing comparison as absent', async () => {
  const record = createConfigValueRecordClient({
    baseUrl: 'https://record.example.test',
    token: 'fixture-token',
    transport: async () => Response.json({ error: 'config value not found' }, { status: 404 }),
  })
  const store = createConfigStore({
    record,
    identity: async () => ({ userId: 'user', personalSpaceId: 'personal-space' }),
    readCredentialPreferences: async () => [],
    crypto: {
      seal: async () => {
        throw new Error('not reached')
      },
      open: async () => {
        throw new Error('not reached')
      },
    },
  })

  await expect(
    store.compareConfigValue({
      path: 'fixture/url',
      type: 'url',
      value: 'https://example.test',
      project: project(),
      scope: 'shared',
    }),
  ).resolves.toBe('absent')
})

test('a missing config remedy names the type declared by its path', async () => {
  const { store } = fixture()
  await expect(store.getConfig('github/token', project())).rejects.toThrow(
    `config github/token is missing; run ${PLATFORM_SLUG} config set github/token --type token`,
  )
})

test('set then resolve plain and secret values without exposing a secret in list output', async () => {
  const { store } = fixture()
  const target = project()
  await store.setConfig({
    path: 'stopal/mcp/url',
    type: 'url',
    value: 'https://example.test',
    project: target,
    scope: 'shared',
  })
  await store.setConfig({
    path: 'stopal/mcp/token',
    type: 'token',
    value: 'fixture-token-text',
    project: target,
    scope: 'personal',
  })
  expect(await resolvedValue(store, 'stopal/mcp/url', target)).toBe('https://example.test')
  expect(await resolvedValue(store, 'stopal/mcp/token', target)).toBe('fixture-token-text')
  const listed = await store.listConfig(target, 'stopal/mcp/token')
  expect(listed[0]).not.toHaveProperty('envelope')
  expect(listed[0]?.hint).toBe('fixt…text')
})

test('personal project config wins over shared config at the same path', async () => {
  const { store } = fixture()
  const target = project()
  const input = { path: 'stopal/mcp/url', type: 'url' as const, project: target }
  await store.setConfig({ ...input, value: 'https://shared.example.test', scope: 'shared' })
  await store.setConfig({ ...input, value: 'https://personal.example.test', scope: 'personal' })
  expect(await resolvedValue(store, input.path, target)).toBe('https://personal.example.test')
})

test('a path whose variable collides with an account value in reach is refused', async () => {
  const { store } = fixture()
  const target = project()
  await store.setConfig({
    path: 'stopal-mcp/url',
    type: 'url',
    value: 'https://account.example.test',
    project: accountProject(),
    scope: 'personal',
    account: true,
  })
  await expect(
    store.setConfig({
      path: 'stopal/mcp-url',
      type: 'url',
      value: 'https://shared.example.test',
      project: target,
      scope: 'shared',
    }),
  ).rejects.toThrow('generates STOPAL_MCP_URL, already used by stopal-mcp/url')
})

test('checkConfigValue refuses reserved variables, collisions, and invalid values', async () => {
  const { store } = fixture()
  const target = project()
  await store.setConfig({
    path: 'stopal-mcp/url',
    type: 'url',
    value: 'https://stored.example.test',
    project: target,
    scope: 'shared',
  })

  await expect(
    store.checkConfigValue({
      path: 'ld/preload/text',
      type: 'text',
      value: 'fixture-library',
      project: target,
      scope: 'shared',
    }),
  ).rejects.toThrow('reserved variable LD_PRELOAD_TEXT')
  await expect(
    store.checkConfigValue({
      path: 'stopal/mcp-url',
      type: 'url',
      value: 'https://candidate.example.test',
      project: target,
      scope: 'shared',
    }),
  ).rejects.toThrow('generates STOPAL_MCP_URL, already used by stopal-mcp/url')
  await expect(
    store.checkConfigValue({
      path: 'fixture/url',
      type: 'url',
      value: 'not a url',
      project: target,
      scope: 'shared',
    }),
  ).rejects.toThrow('is not a valid url')
})

test('account config resolves through project reach', async () => {
  const { store } = fixture()
  const target = project()
  await store.setConfig({
    path: 'stopal/mcp/url',
    type: 'url',
    value: 'https://account.example.test',
    project: accountProject(),
    scope: 'personal',
    account: true,
  })
  expect(await resolvedValue(store, 'stopal/mcp/url', target)).toBe('https://account.example.test')
})

test('project resolution includes a space-wide shared config', async () => {
  const { store } = fixture()
  const space = project(null)
  await store.setConfig({
    path: 'stopal/mcp/url',
    type: 'url',
    value: 'https://space.example.test',
    project: space,
    scope: 'shared',
  })
  expect(await resolvedValue(store, 'stopal/mcp/url', { ...space, id: 'project-id' })).toBe(
    'https://space.example.test',
  )
})

test('runWithConfig passes resolved values under their stored variables', async () => {
  const { store } = fixture()
  const target = project()
  await store.setConfig({
    path: 'stopal/mcp/url',
    type: 'url',
    value: 'https://example.test',
    project: target,
    scope: 'shared',
  })
  await store.setConfig({
    path: 'stopal/login/username',
    type: 'username',
    value: 'fixture-user',
    project: target,
    scope: 'shared',
  })
  const environment = await store.runWithConfig(
    ['stopal/mcp/url', 'stopal/login/username'],
    target,
    {},
    {},
    async (values) => values,
  )
  expect(environment).toEqual({
    STOPAL_MCP_URL: 'https://example.test',
    STOPAL_LOGIN_USERNAME: 'fixture-user',
  })
})

test('project run and check enumerate only paths at the selected mode and environment', async () => {
  const { store } = fixture()
  const target = project()
  await store.setConfig({
    path: 'first/text',
    type: 'text',
    value: 'fixture-first',
    project: target,
    scope: 'shared',
  })
  await store.setConfig({
    path: 'second/url',
    type: 'url',
    value: 'https://second.example.test',
    project: target,
    scope: 'shared',
  })
  await store.setConfig({
    path: 'live/text',
    type: 'text',
    value: 'fixture-live',
    project: target,
    scope: 'shared',
    mode: 'live',
  })

  const environment = await store.runWithConfig(
    null,
    target,
    {},
    { CALLER_VALUE: 'fixture-caller' },
    async (values) => values,
  )
  expect(environment).toEqual({
    CALLER_VALUE: 'fixture-caller',
    FIRST_TEXT: 'fixture-first',
    SECOND_URL: 'https://second.example.test',
  })
  expect(await store.checkConfig(target)).toEqual([
    { path: 'first/text', status: 'unchecked', reason: 'no check is declared' },
    { path: 'second/url', status: 'unchecked', reason: 'no check is declared' },
  ])
})

test('set refuses reserved variables and run skips reserved and caller-owned variables', async () => {
  const { store, rows } = fixture()
  const target = project()
  await expect(
    store.setConfig({
      path: 'ld/preload/text',
      type: 'text',
      value: 'fixture-library',
      project: target,
      scope: 'shared',
    }),
  ).rejects.toThrow('reserved variable LD_PRELOAD_TEXT; choose another path')

  rows.push(
    {
      id: 'reserved-row',
      path: 'ld/preload/text',
      variable: 'LD_PRELOAD_TEXT',
      type: 'text',
      mode: 'default',
      environment: 'local',
      scope: 'space',
      projectId: 'project-id',
      reachSpaceIds: null,
      plainValue: 'fixture-library',
      dekId: null,
      hint: null,
      rowVersion: 1,
      updatedAt: new Date(0).toISOString(),
      ownerSpaceId: 'project-space',
    },
    {
      id: 'caller-row',
      path: 'fixture/url',
      variable: 'FIXTURE_URL',
      type: 'url',
      mode: 'default',
      environment: 'local',
      scope: 'space',
      projectId: 'project-id',
      reachSpaceIds: null,
      plainValue: 'https://stored.example.test',
      dekId: null,
      hint: null,
      rowVersion: 1,
      updatedAt: new Date(0).toISOString(),
      ownerSpaceId: 'project-space',
    },
  )
  const result = await store.runWithConfig(
    ['ld/preload/text', 'fixture/url'],
    target,
    {},
    { FIXTURE_URL: 'https://caller.example.test' },
    async (environment, skippedVariables) => ({ environment, skippedVariables }),
  )
  expect(result).toEqual({
    environment: { FIXTURE_URL: 'https://caller.example.test' },
    skippedVariables: ['LD_PRELOAD_TEXT', 'FIXTURE_URL'],
  })
})

test('worker run refuses record connections before resolving them', async () => {
  const { store, rows } = fixture({ failOpen: true })
  rows.push({
    id: 'record-connection-row',
    path: `${PLATFORM_SLUG}/record/url`,
    variable: 'BOTTEGA_RECORD_URL',
    type: 'url',
    mode: 'default',
    environment: 'local',
    scope: 'space',
    projectId: 'project-id',
    reachSpaceIds: null,
    plainValue: 'https://record.example.test',
    dekId: null,
    hint: null,
    rowVersion: 1,
    updatedAt: new Date(0).toISOString(),
    ownerSpaceId: 'project-space',
  })
  await expect(
    store.runWithConfig(
      [`${PLATFORM_SLUG}/record/url`],
      project(),
      {},
      { BOTTEGA_DEPTH: '1' },
      async (environment) => environment,
    ),
  ).rejects.toThrow(
    'record database connections are withheld from workers; the architect session runs work that needs one',
  )
})

test('get, run and check resolve the requested mode and environment', async () => {
  const { store } = fixture()
  const target = project()
  for (const [mode, value] of [
    ['default', 'fixture-default-token'],
    ['live', 'fixture-live-token'],
  ] as const)
    await store.setConfig({
      path: 'github/token',
      type: 'token',
      value,
      project: target,
      scope: 'personal',
      mode,
      environment: 'local',
    })

  expect((await store.getConfig('github/token', target, { mode: 'live' })).mode).toBe('live')
  expect(
    await store.runWithConfig(
      ['github/token'],
      target,
      { mode: 'live', environment: 'local' },
      {},
      async (environment) => environment.GITHUB_TOKEN,
    ),
  ).toBe('fixture-live-token')
  const authorizations: Array<string | null> = []
  await store.checkConfig(target, { mode: 'live', environment: 'local' }, async (_url, init) => {
    authorizations.push(new Headers(init.headers).get('authorization'))
    return new Response(null, { status: 200 })
  })
  expect(authorizations).toEqual(['Bearer fixture-live-token'])
})

test('a secret that does not open on read-back is removed', async () => {
  const { store, rows } = fixture({ failOpen: true })
  await expect(
    store.setConfig({
      path: 'stopal/mcp/token',
      type: 'token',
      value: 'fixture-token-text',
      project: project(),
      scope: 'shared',
    }),
  ).rejects.toThrow('failed read-back after write and was removed')
  expect(rows).toHaveLength(0)
})

test('an existing row in another owner space remains unchanged by a write', async () => {
  const { store, rows } = fixture()
  rows.push({
    id: crypto.randomUUID(),
    path: 'stopal/mcp/url',
    variable: 'STOPAL_MCP_URL',
    type: 'url',
    mode: 'default',
    environment: 'local',
    scope: 'user',
    projectId: 'project-id',
    reachSpaceIds: null,
    plainValue: 'https://other.example.test',
    dekId: null,
    hint: null,
    rowVersion: 7,
    updatedAt: new Date(0).toISOString(),
    ownerSpaceId: 'personal-space',
  })
  await store.setConfig({
    path: 'stopal/mcp/url',
    type: 'url',
    value: 'https://project.example.test',
    project: project(),
    scope: 'personal',
  })
  expect(rows).toHaveLength(2)
  expect(rows.find((item) => item.ownerSpaceId === 'personal-space')?.rowVersion).toBe(7)
  expect(rows.find((item) => item.ownerSpaceId === 'project-space')).toMatchObject({
    plainValue: 'https://project.example.test',
    rowVersion: 1,
  })
})

test('an explicit all-spaces account reach remains null', async () => {
  const { store, rows } = fixture()
  await store.setConfig({
    path: 'stopal/mcp/url',
    type: 'url',
    value: 'https://account.example.test',
    project: accountProject(),
    scope: 'personal',
    account: true,
    reachSpaceIds: null,
  })
  expect(rows[0]?.reachSpaceIds).toBeNull()
})

test('delete owns complete-address matching and reports ambiguous candidates', async () => {
  const { store, rows } = fixture()
  const target = project()
  const base = await store.setConfig({
    path: 'fixture/url',
    type: 'url',
    value: 'https://default.example.test',
    project: target,
    scope: 'personal',
  })
  await store.setConfig({
    path: 'fixture/url',
    type: 'url',
    value: 'https://live.example.test',
    project: target,
    scope: 'personal',
    mode: 'live',
  })
  await store.deleteConfig({ path: 'fixture/url', project: target, scope: 'personal' })
  expect(rows.map((item) => item.mode)).toEqual(['live'])

  rows.push({ ...base, id: 'duplicate-one' }, { ...base, id: 'duplicate-two' })
  await expect(
    store.deleteConfig({ path: 'fixture/url', project: target, scope: 'personal' }),
  ).rejects.toThrow(/duplicate-one.*duplicate-two/)
})

test('check resolves only declared paths and reports an unreadable declared value', async () => {
  const { store, rows } = fixture({ failOpen: true })
  const base = {
    variable: 'FIXTURE_TOKEN',
    type: 'token' as const,
    mode: 'default' as const,
    environment: 'local' as const,
    scope: 'space' as const,
    projectId: 'project-id',
    reachSpaceIds: null,
    plainValue: undefined,
    dekId: crypto.randomUUID(),
    hint: 'fixt…oken',
    rowVersion: 1,
    updatedAt: new Date(0).toISOString(),
    ownerSpaceId: 'project-space',
    envelope: 'sealed:fixture-token',
  }
  rows.push(
    { ...base, id: crypto.randomUUID(), path: 'github/token', variable: 'GITHUB_TOKEN' },
    { ...base, id: crypto.randomUUID(), path: 'fixture/token' },
  )
  let transports = 0
  const results = await store.checkConfig(project(), {}, async () => {
    transports += 1
    return new Response(null, { status: 200 })
  })
  expect(results).toEqual([
    { path: 'github/token', status: 'unchecked', reason: 'cannot open' },
    { path: 'fixture/token', status: 'unchecked', reason: 'no check is declared' },
  ])
  expect(transports).toBe(0)
})

test('check opens a secret and its same-address sibling before calling transport', async () => {
  const { store, rows } = fixture()
  const base = {
    mode: 'default' as const,
    environment: 'local' as const,
    scope: 'user' as const,
    projectId: 'project-id',
    reachSpaceIds: null,
    rowVersion: 1,
    updatedAt: new Date(0).toISOString(),
    ownerSpaceId: 'project-space',
  }
  rows.push(
    {
      ...base,
      id: 'api-key',
      path: 'fixture/api-key',
      variable: 'FIXTURE_API_KEY',
      type: 'api-key',
      plainValue: undefined,
      envelope: 'sealed:fixture-secret',
      dekId: crypto.randomUUID(),
      hint: 'fixt…cret',
    },
    {
      ...base,
      id: 'url',
      path: 'fixture/url',
      variable: 'FIXTURE_URL',
      type: 'url',
      plainValue: 'https://models.example/v1',
      envelope: undefined,
      dekId: null,
      hint: null,
    },
  )
  const requests: Array<{ url: string; authorization: string | null }> = []
  const results = await store.checkConfig(project(), {}, async (url, init) => {
    requests.push({ url, authorization: new Headers(init.headers).get('authorization') })
    return new Response(null, { status: 200 })
  })
  expect(requests).toEqual([
    { url: 'https://models.example/v1/models', authorization: 'Bearer fixture-secret' },
  ])
  expect(results.find((item) => item.path === 'fixture/api-key')).toEqual({
    path: 'fixture/api-key',
    status: 'ok',
  })
})

test('check never sends a secret to a sibling url from another owner space', async () => {
  const { store, rows } = fixture()
  rows.push(
    {
      id: 'api-key',
      path: 'fixture/api-key',
      variable: 'FIXTURE_API_KEY',
      type: 'api-key',
      mode: 'default',
      environment: 'local',
      scope: 'user',
      projectId: 'project-id',
      reachSpaceIds: null,
      plainValue: undefined,
      envelope: 'sealed:fixture-secret',
      dekId: crypto.randomUUID(),
      hint: 'fixt…cret',
      rowVersion: 1,
      updatedAt: new Date(0).toISOString(),
      ownerSpaceId: 'project-space',
    },
    {
      id: 'url',
      path: 'fixture/url',
      variable: 'FIXTURE_URL',
      type: 'url',
      mode: 'default',
      environment: 'local',
      scope: 'user',
      projectId: null,
      reachSpaceIds: ['project-space'],
      plainValue: 'https://wrong-space.example/v1',
      envelope: undefined,
      dekId: null,
      hint: null,
      rowVersion: 1,
      updatedAt: new Date(0).toISOString(),
      ownerSpaceId: 'personal-space',
    },
  )
  let transports = 0
  const results = await store.checkConfig(project(), {}, async () => {
    transports += 1
    return new Response(null, { status: 200 })
  })
  expect(transports).toBe(0)
  expect(results.find((item) => item.path === 'fixture/api-key')).toEqual({
    path: 'fixture/api-key',
    status: 'unchecked',
    reason: 'same-address sibling fixture/url is missing',
  })
})
