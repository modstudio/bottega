import { expect, test } from 'bun:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { setConfigEntry } from '../config/machine-settings.ts'
import { registerConfigTools } from './mcp-config-tools.ts'
import { installMcpToolSpace } from './mcp-tool-space.ts'

const plain = {
  id: 'row',
  path: 'fixture/url',
  variable: 'FIXTURE_URL',
  type: 'url' as const,
  mode: 'default',
  environment: 'local',
  scope: 'user' as const,
  projectId: null,
  reachSpaceIds: null,
  plainValue: 'https://example.test',
  dekId: null,
  hint: null,
  rowVersion: 1,
  updatedAt: new Date(0).toISOString(),
  ownerSpaceId: 'space',
}

async function withClient(
  run: (client: Client) => Promise<void>,
  overrides: Parameters<typeof registerConfigTools>[1] = {},
) {
  const server = new McpServer({ name: 'config-test', version: '1' })
  installMcpToolSpace(server)
  registerConfigTools(server, {
    project: async () => ({ id: null, spaceId: 'space', destinationSpaceId: 'space' }),
    store: () =>
      ({
        listConfig: async () => [plain],
        getConfigMetadata: async () => ({
          ...plain,
          plainValue: undefined,
          type: 'token' as const,
          hint: 'fixt…cret',
        }),
        setConfig: async () => plain,
      }) as never,
    client: () => ({}) as never,
    getSetting: async (key, requested) => ({
      key,
      value: 'fixture-host',
      home: requested ?? 'machine',
      source: 'machine.toml',
    }),
    listMachineSettings: () => [],
    listSettings: async () => [],
    setSetting: async (key, value) => ({
      home: 'machine' as const,
      row: { key, value, scope: 'machine' },
    }),
    hasRecordSession: () => true,
    ...overrides,
  })
  const client = new Client({ name: 'client', version: '1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  try {
    await run(client)
  } finally {
    await client.close()
    await server.close()
  }
}

test('config MCP tools list/get plain data or hints and refuse secret writes', async () => {
  await withClient(async (client) => {
    const listed = await client.callTool({ name: 'list_config', arguments: {} })
    expect(JSON.stringify(listed.content)).toContain('https://example.test')
    const got = await client.callTool({ name: 'get_config', arguments: { path: 'fixture/token' } })
    expect(JSON.stringify(got.content)).toContain('fixt…cret')
    const set = await client.callTool({
      name: 'set_config',
      arguments: { path: 'fixture/url', type: 'url', value: 'https://example.test' },
    })
    expect(set.isError).not.toBe(true)
    const settingSet = await client.callTool({
      name: 'set_config',
      arguments: { path: 'machine.browser_tools', value: 'on', machine: true },
    })
    expect(settingSet.isError).not.toBe(true)
    const settingGet = await client.callTool({
      name: 'get_config',
      arguments: { path: 'machine.browser_tools' },
    })
    expect(JSON.stringify(settingGet.content)).toContain('fixture-host')
    const spaceSettingGet = await client.callTool({
      name: 'get_config',
      arguments: { path: 'autonomy.preset', space: 'fixture' },
    })
    expect(spaceSettingGet.isError).not.toBe(true)
    const spaceSettingSet = await client.callTool({
      name: 'set_config',
      arguments: { path: 'autonomy.preset', value: 'autonomous', space: 'fixture' },
    })
    expect(spaceSettingSet.isError).not.toBe(true)
    const spaceList = await client.callTool({
      name: 'list_config',
      arguments: { space: 'fixture' },
    })
    expect(spaceList.isError).not.toBe(true)
    const refused = await client.callTool({
      name: 'set_config',
      arguments: { path: 'fixture/token', type: 'token', value: 'fixture-secret' },
    })
    expect(refused.isError).toBe(true)
    expect(JSON.stringify(refused.content)).toContain(`${PLATFORM_SLUG} config set`)
    expect(JSON.stringify(refused.content)).not.toContain('fixture-secret')
    const invalid = await client.callTool({ name: 'get_config', arguments: { path: 'INVALID' } })
    expect(invalid.isError).toBe(true)
    expect(JSON.stringify(invalid.content)).toContain(
      'configuration value paths have two or three lower-case slug segments separated by /',
    )
  })
})

test('set_config refuses autonomy writes from a worker environment', async () => {
  await withClient(
    async (client) => {
      const refused = await client.callTool({
        name: 'set_config',
        arguments: { path: 'autonomy.preset', value: 'autonomous' },
      })
      expect(refused.isError).toBe(true)
      expect(JSON.stringify(refused.content)).toContain(
        'refusing user-only machine config write from an orchestrator worker run',
      )
    },
    {
      setSetting: async (key, value, requested, expected, client, _environment, factory, options) =>
        setConfigEntry(
          key,
          value,
          requested,
          expected,
          client,
          { BOTTEGA_RUN_ID: 'worker-run' },
          factory,
          options,
        ),
    },
  )
})

test('list_config passes a value path prefix through to the store', async () => {
  await withClient(
    async (client) => {
      const listed = await client.callTool({
        name: 'list_config',
        arguments: { path: 'stopal' },
      })
      expect(listed.isError).not.toBe(true)
      expect(JSON.stringify(listed.content)).toContain('https://example.test')
    },
    {
      store: () =>
        ({
          listConfig: async (_project: unknown, path?: string) => {
            expect(path).toBe('stopal')
            return [plain]
          },
        }) as never,
    },
  )
})

test('typed config paths get, list and set in the named space', async () => {
  const routed: unknown[] = []
  await withClient(
    async (client) => {
      for (const [name, args] of [
        ['get_config', { path: 'fixture/url' }],
        ['list_config', { path: 'fixture' }],
        ['set_config', { path: 'fixture/url', value: 'https://example.test', type: 'url' }],
      ] as const) {
        const result = await client.callTool({ name, arguments: { ...args, space: 'other' } })
        expect(result.isError, name).not.toBe(true)
      }
      expect(new Set(routed)).toEqual(new Set(['other']))
      const lookups = routed.length
      const unscoped = await client.callTool({ name: 'list_config', arguments: { machine: true } })
      expect(unscoped.isError).not.toBe(true)
      expect(routed).toHaveLength(lookups)
    },
    {
      project: async ({ space }) => {
        routed.push(space)
        return { id: null, spaceId: 'other', destinationSpaceId: 'other' }
      },
    },
  )
})

test('config reads pass a named project with the space and set refuses both', async () => {
  const selections: unknown[] = []
  const writes: string[] = []
  await withClient(
    async (client) => {
      const both = { project: 'fixture', space: 'other' }
      for (const [name, args] of [
        ['list_config', {}],
        ['get_config', { path: 'autonomy.preset' }],
        ['get_config', { path: 'fixture/url' }],
      ] as const) {
        selections.length = 0
        const result = await client.callTool({ name, arguments: { ...args, ...both } })
        expect(result.isError, name).not.toBe(true)
        expect(selections.length, name).toBeGreaterThan(0)
        for (const selection of selections) expect(selection, name).toEqual(both)
      }
      for (const args of [
        { path: 'autonomy.preset', value: 'autonomous' },
        { path: 'fixture/url', value: 'https://example.test', type: 'url' },
      ]) {
        const result = await client.callTool({
          name: 'set_config',
          arguments: { ...args, ...both },
        })
        expect(result.isError, args.path).toBe(true)
        expect(JSON.stringify(result.content)).toContain('mutually exclusive')
      }
      expect(writes).toEqual([])
    },
    {
      project: async (selection) => {
        selections.push(selection)
        return { id: null, spaceId: 'other', destinationSpaceId: 'other' }
      },
      setSetting: async (key, value) => {
        writes.push(key)
        return { home: 'machine' as const, row: { key, value, scope: 'machine' } }
      },
      store: () =>
        ({
          listConfig: async () => [plain],
          getConfigMetadata: async () => plain,
          setConfig: async () => {
            writes.push('value')
            return plain
          },
        }) as never,
    },
  )
})
