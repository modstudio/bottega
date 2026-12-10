import { expect, test } from 'bun:test'
import type { ConfigValue, ConfigValueRecordClient } from './record-client.ts'
import { type ConfigStoreDeps, createConfigStore } from './service.ts'

function fixture(options: { failOpen?: boolean } = {}) {
  const rows: Array<ConfigValue & { ownerSpaceId: string }> = []
  const expectedVersions: Array<number | null> = []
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
      if (!found) throw new Error('not found')
      const { ownerSpaceId: _owner, ...row } = found
      return row
    },
    put: async (
      value: Omit<ConfigValue, 'id' | 'rowVersion' | 'updatedAt'> & {
        expectedRowVersion: number | null
      },
      destination: { destinationSpaceId: string },
    ) => {
      expectedVersions.push(value.expectedRowVersion)
      const existing = rows.find(
        (row) =>
          row.ownerSpaceId === destination.destinationSpaceId &&
          row.path === value.path &&
          row.scope === value.scope &&
          row.projectId === value.projectId,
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
    delete: async (address: { path: string }, destination: { destinationSpaceId: string }) => {
      const index = rows.findIndex(
        (row) => row.ownerSpaceId === destination.destinationSpaceId && row.path === address.path,
      )
      if (index >= 0) rows.splice(index, 1)
      return { deleted: true as const }
    },
  } as unknown as ConfigValueRecordClient
  const deps: ConfigStoreDeps = {
    record,
    identity: async () => ({ userId: 'user', personalSpaceId: 'personal-space' }),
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
  return { store: createConfigStore(deps), rows, expectedVersions }
}

test('set then resolve plain and secret values without exposing a secret in list output', async () => {
  const { store } = fixture()
  const project = { id: 'project-id', spaceId: 'project-space' }
  await store.setConfig({
    path: 'stopal/mcp/url',
    type: 'url',
    value: 'https://example.test',
    project,
    scope: 'shared',
  })
  await store.setConfig({
    path: 'stopal/mcp/token',
    type: 'token',
    value: 'fixture-token-text',
    project,
    scope: 'personal',
  })
  expect((await store.resolveConfig('stopal/mcp/url', project)).value).toBe('https://example.test')
  expect((await store.resolveConfig('stopal/mcp/token', project)).value).toBe('fixture-token-text')
  const listed = await store.listConfig(project, 'stopal/mcp/token')
  expect(listed[0]).not.toHaveProperty('envelope')
  expect(listed[0]?.hint).toBe('fixt…text')
})

test('personal project config wins over shared config at the same path', async () => {
  const { store } = fixture()
  const project = { id: 'project-id', spaceId: 'project-space' }
  const input = { path: 'stopal/mcp/url', type: 'url' as const, project }
  await store.setConfig({ ...input, value: 'https://shared.example.test', scope: 'shared' })
  await store.setConfig({ ...input, value: 'https://personal.example.test', scope: 'personal' })
  expect((await store.resolveConfig(input.path, project)).value).toBe(
    'https://personal.example.test',
  )
})

test('a path whose variable collides with an account value in reach is refused', async () => {
  const { store } = fixture()
  const project = { id: 'project-id', spaceId: 'project-space' }
  await store.setConfig({
    path: 'stopal-mcp/url',
    type: 'url',
    value: 'https://account.example.test',
    project,
    scope: 'personal',
    account: true,
  })
  await expect(
    store.setConfig({
      path: 'stopal/mcp-url',
      type: 'url',
      value: 'https://shared.example.test',
      project,
      scope: 'shared',
    }),
  ).rejects.toThrow('generates STOPAL_MCP_URL, already used by stopal-mcp/url')
})

test('account config resolves through project reach', async () => {
  const { store } = fixture()
  const project = { id: 'project-id', spaceId: 'project-space' }
  await store.setConfig({
    path: 'stopal/mcp/url',
    type: 'url',
    value: 'https://account.example.test',
    project,
    scope: 'personal',
    account: true,
  })
  expect((await store.resolveConfig('stopal/mcp/url', project)).value).toBe(
    'https://account.example.test',
  )
})

test('project resolution includes a space-wide shared config', async () => {
  const { store } = fixture()
  const space = { id: null, spaceId: 'project-space' }
  await store.setConfig({
    path: 'stopal/mcp/url',
    type: 'url',
    value: 'https://space.example.test',
    project: space,
    scope: 'shared',
  })
  expect((await store.resolveConfig('stopal/mcp/url', { ...space, id: 'project-id' })).value).toBe(
    'https://space.example.test',
  )
})

test('runWithConfig passes resolved values under their stored variables', async () => {
  const { store } = fixture()
  const project = { id: 'project-id', spaceId: 'project-space' }
  await store.setConfig({
    path: 'stopal/mcp/url',
    type: 'url',
    value: 'https://example.test',
    project,
    scope: 'shared',
  })
  await store.setConfig({
    path: 'stopal/login/username',
    type: 'username',
    value: 'fixture-user',
    project,
    scope: 'shared',
  })
  const environment = await store.runWithConfig(
    ['stopal/mcp/url', 'stopal/login/username'],
    project,
    async (values) => values,
  )
  expect(environment).toEqual({
    STOPAL_MCP_URL: 'https://example.test',
    STOPAL_LOGIN_USERNAME: 'fixture-user',
  })
})

test('a secret that does not open on read-back is removed', async () => {
  const { store, rows } = fixture({ failOpen: true })
  await expect(
    store.setConfig({
      path: 'stopal/mcp/token',
      type: 'token',
      value: 'fixture-token-text',
      project: { id: 'project-id', spaceId: 'project-space' },
      scope: 'shared',
    }),
  ).rejects.toThrow('failed read-back after write and was removed')
  expect(rows).toHaveLength(0)
})

test('an existing row in another owner space never supplies the write version', async () => {
  const { store, rows, expectedVersions } = fixture()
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
    project: { id: 'project-id', spaceId: 'project-space' },
    scope: 'personal',
  })
  expect(expectedVersions.at(-1)).toBeNull()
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
  const results = await store.checkConfig(
    { id: 'project-id', spaceId: 'project-space' },
    async () => {
      transports += 1
      return new Response(null, { status: 200 })
    },
  )
  expect(results).toEqual([
    { path: 'github/token', status: 'unchecked', reason: 'cannot open' },
    { path: 'fixture/token', status: 'unchecked', reason: 'no check is declared' },
  ])
  expect(transports).toBe(0)
})
