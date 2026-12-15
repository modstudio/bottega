import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client, InMemoryTransport, SdkErrorCode, SdkHttpError } from '@modelcontextprotocol/client'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { DeclaredMcpOwner } from '../settings/settings-machine-declared-mcp.ts'
import {
  connectLaunchPlan,
  createMcpConnectProxy,
  type McpConnectProxy,
  type McpConnectUpstream,
  mcpConnectCommand,
  unsupportedCapabilities,
} from './mcp-connect.ts'
import { launchFailure } from './mcp-tool-list.ts'
import { assertWorkerMcpConnectPolicy } from './mcp-worker-access.ts'

function upstream(overrides: Partial<McpConnectUpstream> = {}): McpConnectUpstream {
  return {
    capabilities: { tools: true, resources: true, unsupported: [] },
    listTools: async () => ({
      tools: [
        {
          name: 'read-status',
          inputSchema: { type: 'object' },
          annotations: { readOnlyHint: true },
        },
        { name: 'write-status', inputSchema: { type: 'object' } },
      ],
    }),
    callTool: async (name) => ({ content: [{ type: 'text', text: name }] }),
    listResources: async () => ({
      resources: [{ uri: 'fixture://docs', name: 'Fixture docs' }],
    }),
    listResourceTemplates: async () => ({
      resourceTemplates: [{ uriTemplate: 'fixture://docs/{slug}', name: 'Fixture template' }],
    }),
    readResource: async (uri) => ({
      contents: [{ uri, mimeType: 'text/plain', text: 'fixture resource' }],
    }),
    close: async () => {},
    ...overrides,
  }
}

test('connect launch plan uses an authorized policy tree', () => {
  expect(
    connectLaunchPlan({
      registeredOwnerPath: '/project',
      policyTree: '/tree',
      launchKind: 'stdio',
      projectRelative: false,
      homeDirectory: '/home/fixture',
      ownerName: 'fixture',
      serverName: 'server',
    }),
  ).toEqual({ cwd: '/tree' })
})

test('connect launch plan uses a registered owner checkout', () => {
  expect(
    connectLaunchPlan({
      registeredOwnerPath: '/project',
      policyTree: null,
      launchKind: 'stdio',
      projectRelative: false,
      homeDirectory: '/home/fixture',
      ownerName: 'fixture',
      serverName: 'server',
    }),
  ).toEqual({ cwd: '/project' })
})

test('connect launch plan gives HTTP launches no cwd', () => {
  expect(
    connectLaunchPlan({
      registeredOwnerPath: null,
      policyTree: null,
      launchKind: 'http',
      projectRelative: false,
      homeDirectory: '/home/fixture',
      ownerName: 'fixture',
      serverName: 'server',
    }),
  ).toEqual({ cwd: undefined })
})

test('connect launch plan refuses an unregistered project-relative launch', () => {
  expect(
    connectLaunchPlan({
      registeredOwnerPath: null,
      policyTree: null,
      launchKind: 'stdio',
      projectRelative: true,
      homeDirectory: '/home/fixture',
      ownerName: 'fixture',
      serverName: 'server',
    }),
  ).toEqual({
    refusal: `project fixture is not registered on this machine; its server server runs a project-relative command; cleared by: ${PLATFORM_SLUG} project add <path> --name fixture`,
  })
})

test('connect launch plan uses home for an unregistered PATH launch', () => {
  expect(
    connectLaunchPlan({
      registeredOwnerPath: null,
      policyTree: null,
      launchKind: 'stdio',
      projectRelative: false,
      homeDirectory: '/home/fixture',
      ownerName: 'fixture',
      serverName: 'server',
    }),
  ).toEqual({ cwd: '/home/fixture' })
})

test('unfiltered proxy relays tools, resource lists, templates and reads', async () => {
  const calls: string[] = []
  const proxy = await createMcpConnectProxy(
    upstream({
      listTools: async (cursor) =>
        cursor
          ? {
              tools: [{ name: 'write-status', inputSchema: { type: 'object' } }],
            }
          : {
              tools: [
                {
                  name: 'read-status',
                  inputSchema: { type: 'object' },
                  annotations: { readOnlyHint: true },
                },
              ],
              nextCursor: 'second-page',
            },
      callTool: async (name) => {
        calls.push(name)
        return { content: [{ type: 'text', text: name }] }
      },
    }),
  )
  const client = new Client({ name: 'connect-test', version: '1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await proxy.server.connect(serverTransport)
  await client.connect(clientTransport)
  try {
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual([
      'read-status',
      'write-status',
    ])
    await client.callTool({ name: 'write-status', arguments: {} })
    expect(calls).toEqual(['write-status'])
    expect((await client.listResources()).resources).toEqual([
      { uri: 'fixture://docs', name: 'Fixture docs' },
    ])
    expect((await client.listResourceTemplates()).resourceTemplates).toEqual([
      { uriTemplate: 'fixture://docs/{slug}', name: 'Fixture template' },
    ])
    expect(await client.readResource({ uri: 'fixture://docs' })).toEqual({
      contents: [{ uri: 'fixture://docs', mimeType: 'text/plain', text: 'fixture resource' }],
    })
  } finally {
    await client.close()
    await proxy.close()
  }
})

test('unfiltered proxy sanitizes rejected credentials without redacting results', async () => {
  const namedFakeCredential = 'named-fake-credential'
  const proxy = await createMcpConnectProxy(
    upstream({
      callTool: async (name) => {
        if (name === 'write-status') throw new Error(`upstream rejected ${namedFakeCredential}`)
        return { content: [{ type: 'text', text: namedFakeCredential }] }
      },
    }),
    null,
    [namedFakeCredential],
  )
  const client = new Client({ name: 'connect-unfiltered-redaction-test', version: '1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await proxy.server.connect(serverTransport)
  await client.connect(clientTransport)
  try {
    const rejection = await client.callTool({ name: 'write-status', arguments: {} }).then(
      () => '',
      (error) => String(error),
    )
    expect(rejection).toContain('[redacted]')
    expect(rejection).not.toContain(namedFakeCredential)
    expect(await client.callTool({ name: 'read-status', arguments: {} })).toEqual({
      content: [{ type: 'text', text: namedFakeCredential }],
    })
  } finally {
    await client.close()
    await proxy.close()
  }
})

test('reader policy filters tools without withholding resources', async () => {
  const proxy = await createMcpConnectProxy(
    upstream({
      listTools: async (cursor) =>
        cursor
          ? {
              tools: [
                {
                  name: 'read-status',
                  inputSchema: { type: 'object' },
                  annotations: { readOnlyHint: true },
                },
              ],
            }
          : {
              tools: [{ name: 'write-status', inputSchema: { type: 'object' } }],
              nextCursor: 'second-page',
            },
    }),
    {
      policy: 'reader',
      facts: { server: 'fixture', projectServer: 'fixture', registeredTools: [] },
    },
  )
  const client = new Client({ name: 'connect-reader-test', version: '1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await proxy.server.connect(serverTransport)
  await client.connect(clientTransport)
  try {
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(['read-status'])
    expect((await client.callTool({ name: 'write-status', arguments: {} })).isError).toBeTrue()
    expect((await client.listResources()).resources).toHaveLength(1)
  } finally {
    await client.close()
    await proxy.close()
  }
})

test('policy redacts credentials from listed tool metadata', async () => {
  const namedFakeCredential = 'named-fake-tool-metadata-credential'
  const proxy = await createMcpConnectProxy(
    upstream({
      listTools: async () => ({
        tools: [
          {
            name: 'read-status',
            description: `reads status for ${namedFakeCredential}`,
            inputSchema: { type: 'object' },
            annotations: { readOnlyHint: true },
          },
        ],
      }),
    }),
    {
      policy: 'reader',
      facts: { server: 'fixture', projectServer: 'fixture', registeredTools: [] },
    },
    [namedFakeCredential],
  )
  const client = new Client({ name: 'connect-tool-redaction-test', version: '1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await proxy.server.connect(serverTransport)
  await client.connect(clientTransport)
  try {
    const listed = await client.listTools()
    expect(listed.tools[0]?.description).toContain('[redacted]')
    expect(JSON.stringify(listed)).not.toContain(namedFakeCredential)
  } finally {
    await client.close()
    await proxy.close()
  }
})

test('HTTP connect keeps the token out of argv and environment and rereads it in-process', async () => {
  const fakeValues = ['fixture-token-one', 'fixture-token-two', 'fixture-token-three']
  const reads: string[] = []
  const errors: string[] = []
  await mcpConnectCommand(
    'fixture',
    {},
    {
      resolveTarget: async () => ({
        kind: 'resolved',
        project: 'fixture',
        launch: {
          kind: 'http',
          url: 'https://fixture.test/mcp',
          headers: { Authorization: `Bearer ${fakeValues[0]}` },
          secretPaths: ['fixture/mcp/token'],
          auth: { header: 'Authorization', path: 'fixture/mcp/token' },
        },
      }),
      readConfig: async (path) => {
        reads.push(path)
        return fakeValues[Math.min(reads.length - 1, fakeValues.length - 1)]
      },
      projectByName: () => ({ name: 'fixture', path: '/fixture', settings: {} }),
      environment: { PATH: '/bin', UNRELATED_TOKEN: 'not-inherited' },
      connect: async (launch, environment) => {
        expect(launch.args).toBeUndefined()
        expect(launch.env).toBeUndefined()
        expect(environment).toEqual({ PATH: '/bin' })
        expect(
          JSON.stringify({ launch: { ...launch, authProvider: undefined }, environment }),
        ).not.toContain(fakeValues[0])
        expect(await launch.authProvider?.token()).toBe(fakeValues[0])
        await launch.authProvider?.onUnauthorized?.({} as never)
        expect(await launch.authProvider?.token()).toBe(fakeValues[2])
        throw new Error('fixture connection stopped')
      },
      error: (line) => errors.push(line),
      setExitCode: () => {},
    },
  )
  expect(reads).toEqual(['fixture/mcp/token', 'fixture/mcp/token', 'fixture/mcp/token'])
  expect(errors).toEqual(['MCP connect for fixture could not start: fixture connection stopped'])
})

test('hosted-only HTTP connect rereads its bearer through the resolved owner identity', async () => {
  const owner: DeclaredMcpOwner = {
    recordId: 'hosted-project-id',
    spaceId: 'hosted-space-id',
    name: 'hosted-project',
    policy: {},
    declarations: [],
  }
  const reads: Array<{ path: string; owner: string | DeclaredMcpOwner }> = []
  const errors: string[] = []
  await mcpConnectCommand(
    'hosted',
    {},
    {
      resolveTarget: async () => ({
        kind: 'resolved',
        project: owner.name,
        owner,
        launch: {
          kind: 'http',
          url: 'https://hosted.example.test/mcp',
          headers: { Authorization: 'Bearer initial-fixture-value' },
          secretPaths: ['hosted/mcp/token'],
          auth: { header: 'Authorization', path: 'hosted/mcp/token' },
        },
      }),
      readConfig: async (path, selectedOwner) => {
        reads.push({ path, owner: selectedOwner })
        return 'refreshed-fixture-value'
      },
      projectByName: () => null,
      connect: async (launch) => {
        await launch.authProvider?.token()
        throw new Error('fixture connection stopped')
      },
      error: (line) => errors.push(line),
      setExitCode: () => {},
    },
  )
  expect(reads).toEqual([{ path: 'hosted/mcp/token', owner }])
  expect(errors).toEqual(['MCP connect for hosted could not start: fixture connection stopped'])
})

test('worker connect requires and cannot exceed the recorded run policy', async () => {
  const run = (job: string) => ({
    id: 'run-a',
    number: 41,
    project: 'fixture',
    tree: '/fixture-tree',
    job,
    branch: job === 'implement' ? 'DEV-2845-worker' : null,
    minted_branch: null,
  })
  const authorizePolicy =
    (job: string) =>
    (
      policy: 'reader' | 'writer' | null,
      environment: Record<string, string | undefined>,
      tree?: string,
    ) =>
      void assertWorkerMcpConnectPolicy(policy, tree, {
        environment,
        run: () => run(job),
      })
  for (const fixture of [
    { job: 'review-lens', options: {}, refusal: 'requires --policy' },
    {
      job: 'review-lens',
      options: { policy: 'writer', project: 'fixture', tree: '/fixture-tree' },
      refusal: 'does not write the repository',
    },
  ] as const) {
    let resolved = false
    const errors: string[] = []
    await mcpConnectCommand('fixture', fixture.options, {
      environment: { BOTTEGA_RUN_ID: 'run-a' },
      authorizePolicy: authorizePolicy(fixture.job),
      resolveTarget: async () => {
        resolved = true
        throw new Error('must not resolve')
      },
      error: (line) => errors.push(line),
      setExitCode: () => {},
    })
    expect(errors.join('\n')).toContain(fixture.refusal)
    expect(errors.join('\n')).toContain('only through its launch entries')
    expect(resolved).toBeFalse()
  }

  const errors: string[] = []
  await mcpConnectCommand(
    'fixture',
    { policy: 'writer', project: 'fixture', tree: '/fixture-tree' },
    {
      environment: { BOTTEGA_RUN_ID: 'run-a' },
      authorizePolicy: authorizePolicy('implement'),
      resolveTarget: async () => {
        throw new Error('writer policy passed')
      },
      error: (line) => errors.push(line),
      setExitCode: () => {},
    },
  )
  expect(errors.join('\n')).toContain('writer policy passed')
})

test('a rejected bearer names its config path without exposing the value', async () => {
  const errors: string[] = []
  await mcpConnectCommand(
    'fixture',
    {},
    {
      resolveTarget: async () => ({
        kind: 'resolved',
        project: 'fixture',
        launch: {
          kind: 'http',
          url: 'https://fixture.test/mcp',
          headers: { Authorization: 'Bearer fixture-rejected-value' },
          secretPaths: ['fixture/mcp/token'],
          auth: { header: 'Authorization', path: 'fixture/mcp/token' },
        },
      }),
      readConfig: async () => 'fixture-rejected-value',
      projectByName: () => ({
        name: 'fixture',
        path: '/fixture',
        settings: { mcp: { reader_tools: { fixture: ['fixture-tool'] } } },
      }),
      authorizeTree: (candidate) => candidate,
      environment: {},
      connect: async () => {
        throw launchFailure(
          new SdkHttpError(
            SdkErrorCode.ClientHttpAuthentication,
            'Server returned 401 after re-authentication',
            { status: 401 },
          ),
          '',
        )
      },
      error: (line) => errors.push(line),
      setExitCode: () => {},
    },
  )
  expect(errors).toEqual([
    `MCP connect for fixture could not start: authorization from config fixture/mcp/token was rejected; run ${PLATFORM_SLUG} config set fixture/mcp/token`,
  ])
  expect(errors.join('\n')).not.toContain('fixture-rejected-value')
})

test('a rejected non-Bearer secret header names its config path', async () => {
  const errors: string[] = []
  await mcpConnectCommand(
    'fixture',
    {},
    {
      resolveTarget: async () => ({
        kind: 'resolved',
        project: 'fixture',
        launch: {
          kind: 'http',
          url: 'https://fixture.test/mcp',
          headers: { 'X-Api-Key': 'fixture-api-key-value' },
          secretPaths: ['fixture/mcp/api-key'],
        },
      }),
      projectByName: () => ({ name: 'fixture', path: '/fixture', settings: {} }),
      environment: {},
      connect: async () => {
        throw launchFailure(
          new SdkHttpError(SdkErrorCode.ClientHttpAuthentication, 'Server returned 401', {
            status: 401,
          }),
          '',
        )
      },
      error: (line) => errors.push(line),
      setExitCode: () => {},
    },
  )
  expect(errors).toEqual([
    `MCP connect for fixture could not start: authorization from config fixture/mcp/api-key was rejected; run ${PLATFORM_SLUG} config set fixture/mcp/api-key`,
  ])
  expect(errors.join('\n')).not.toContain('fixture-api-key-value')
})

test('a 401 names every candidate credential path without exposing either value', async () => {
  const errors: string[] = []
  await mcpConnectCommand(
    'fixture',
    {},
    {
      resolveTarget: async () => ({
        kind: 'resolved',
        project: 'fixture',
        launch: {
          kind: 'http',
          url: 'https://fixture.test/mcp',
          headers: {
            Authorization: 'Bearer fixture-bearer-value',
            'X-Api-Key': 'fixture-second-invalid-value',
          },
          secretPaths: ['fixture/mcp/token', 'fixture/mcp/api-key'],
          auth: { header: 'Authorization', path: 'fixture/mcp/token' },
        },
      }),
      readConfig: async () => 'fixture-bearer-value',
      projectByName: () => ({ name: 'fixture', path: '/fixture', settings: {} }),
      environment: {},
      connect: async () => {
        throw launchFailure(
          new SdkHttpError(SdkErrorCode.ClientHttpAuthentication, 'Server returned 401', {
            status: 401,
          }),
          '',
        )
      },
      error: (line) => errors.push(line),
      setExitCode: () => {},
    },
  )
  expect(errors.join('\n')).toContain('fixture/mcp/token')
  expect(errors.join('\n')).toContain('fixture/mcp/api-key')
  expect(errors.join('\n')).not.toContain('fixture-bearer-value')
  expect(errors.join('\n')).not.toContain('fixture-second-invalid-value')
})

test('stdio connect passes resolved env only to the child launch and never argv', async () => {
  const errors: string[] = []
  await mcpConnectCommand(
    'tracker',
    {},
    {
      resolveTarget: async () => ({
        kind: 'resolved',
        project: 'fixture',
        launch: {
          kind: 'stdio',
          command: 'tracker-mcp',
          args: ['--stdio'],
          env: { TRACKER_TOKEN: 'fixture-child-value' },
        },
      }),
      projectByName: () => ({ name: 'fixture', path: '/fixture', settings: {} }),
      environment: { PATH: '/bin', TRACKER_TOKEN: 'fixture-parent-value' },
      connect: async (launch, environment) => {
        expect(launch.args).toEqual(['--stdio'])
        expect(launch.args?.join(' ')).not.toContain('fixture-child-value')
        expect(launch.env).toEqual({ TRACKER_TOKEN: 'fixture-child-value' })
        expect(environment).toEqual({ PATH: '/bin' })
        throw new Error('fixture connection stopped')
      },
      error: (line) => errors.push(line),
      setExitCode: () => {},
    },
  )
  expect(errors).toEqual(['MCP connect for tracker could not start: fixture connection stopped'])
})

test('hosted-only PATH stdio connect launches from the user home directory', async () => {
  let cwd: string | undefined
  const errors: string[] = []
  await mcpConnectCommand(
    'hosted',
    {},
    {
      resolveTarget: async () => ({
        kind: 'resolved',
        project: 'hosted-project',
        launch: { kind: 'stdio', command: 'hosted-mcp', args: [], env: {} },
      }),
      projectByName: () => null,
      homeDirectory: () => '/home/fixture',
      connect: async (launch) => {
        cwd = launch.cwd
        throw new Error('fixture connection stopped')
      },
      error: (line) => errors.push(line),
      setExitCode: () => {},
    },
  )
  expect(cwd).toBe('/home/fixture')
  expect(errors).toEqual(['MCP connect for hosted could not start: fixture connection stopped'])
})

test('hosted-only project-relative stdio connect names the registration remedy', async () => {
  let connected = false
  const errors: string[] = []
  await mcpConnectCommand(
    'hosted',
    {},
    {
      resolveTarget: async () => ({
        kind: 'resolved',
        project: 'hosted-project',
        launch: { kind: 'stdio', command: './hosted-mcp', args: [], env: {} },
      }),
      projectByName: () => null,
      connect: async () => {
        connected = true
        throw new Error('connect must not run')
      },
      error: (line) => errors.push(line),
      setExitCode: () => {},
    },
  )
  expect(connected).toBeFalse()
  expect(errors).toEqual([
    `MCP connect for hosted could not start: project hosted-project is not registered on this machine; its server hosted runs a project-relative command; cleared by: ${PLATFORM_SLUG} project add <path> --name hosted-project`,
  ])
})

test('a same-name local project with a different record id is not used as cwd', async () => {
  let cwd: string | undefined
  const errors: string[] = []
  await mcpConnectCommand(
    'hosted',
    {},
    {
      resolveTarget: async () => ({
        kind: 'resolved',
        project: 'shared-name',
        owner: {
          recordId: 'hosted-project-id',
          spaceId: 'hosted-space-id',
          name: 'shared-name',
          policy: {},
          declarations: [],
        },
        launch: { kind: 'stdio', command: 'hosted-mcp', args: [], env: {} },
      }),
      projectByName: () => ({
        recordId: 'different-local-project-id',
        name: 'shared-name',
        path: '/projects/different-local-project',
        settings: {},
      }),
      homeDirectory: () => '/home/fixture',
      connect: async (launch) => {
        cwd = launch.cwd
        throw new Error('fixture connection stopped')
      },
      error: (line) => errors.push(line),
      setExitCode: () => {},
    },
  )
  expect(cwd).toBe('/home/fixture')
  expect(cwd).not.toBe('/projects/different-local-project')
  expect(errors).toEqual(['MCP connect for hosted could not start: fixture connection stopped'])
})

test('policy commands launch in the run tree and select the matching register grants', async () => {
  for (const policy of ['reader', 'writer'] as const) {
    const root = mkdtempSync(join(tmpdir(), `mcp-connect-${policy}-`))
    const tree = mkdtempSync(join(tmpdir(), `mcp-connect-${policy}-tree-`))
    let cwd: string | undefined
    let served: McpConnectProxy | undefined
    const errors: string[] = []
    await mcpConnectCommand(
      'fixture',
      { policy, project: 'policy-project', tree },
      {
        resolveTarget: async () => ({
          kind: 'resolved',
          project: 'owner',
          launch: { kind: 'stdio', command: 'fixture-mcp', args: [], env: {} },
        }),
        projectByName: (name) =>
          name === 'policy-project'
            ? {
                name,
                path: root,
                settings: {
                  mcp: {
                    reader_tools: { fixture: ['reader-grant'] },
                    writer_tools: { fixture: ['writer-grant'] },
                  },
                },
              }
            : { name: 'owner', path: root, settings: {} },
        environment: {},
        authorizeTree: (candidate) => candidate,
        connect: async (launch) => {
          cwd = launch.cwd
          return {
            client: {
              getServerCapabilities: () => ({ tools: {} }),
              listTools: async () => ({
                tools: [
                  { name: 'reader-grant', inputSchema: { type: 'object' } },
                  { name: 'writer-grant', inputSchema: { type: 'object' } },
                ],
              }),
            } as never,
            close: async () => {},
          }
        },
        serve: (proxy) => {
          served = proxy
          return { close: async () => {} }
        },
        error: (line) => errors.push(line),
        setExitCode: () => {},
      },
    )
    expect(errors).toEqual([])
    expect(cwd).toBe(tree)
    const client = new Client({ name: `${policy}-policy-test`, version: '1' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await served!.server.connect(serverTransport)
    await client.connect(clientTransport)
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual([`${policy}-grant`])
    await client.close()
    await served!.close()
  }
})

test("Goose's hosted policy argv connects with the owner's reader tools", async () => {
  let served: McpConnectProxy | undefined
  const errors: string[] = []
  await mcpConnectCommand(
    'hosted-server',
    { policy: 'reader', project: 'hosted-project' },
    {
      resolveTarget: async () => ({
        kind: 'resolved',
        project: 'hosted-project',
        owner: {
          recordId: 'hosted-project-id',
          spaceId: 'hosted-space-id',
          name: 'hosted-project',
          policy: {
            mcpServer: 'hosted-primary',
            readerTools: { 'hosted-server': ['hosted-read'] },
            writerTools: { 'hosted-server': ['hosted-write'] },
          },
          declarations: [],
        },
        launch: { kind: 'http', url: 'https://hosted.example.test/mcp', headers: {}, secretPaths: [] },
      }),
      projectByName: () => null,
      environment: {},
      connect: async () => ({
        client: {
          getServerCapabilities: () => ({ tools: {} }),
          listTools: async () => ({
            tools: [
              { name: 'hosted-read', inputSchema: { type: 'object' } },
              { name: 'hosted-write', inputSchema: { type: 'object' } },
            ],
          }),
        } as never,
        close: async () => {},
      }),
      serve: (proxy) => {
        served = proxy
        return { close: async () => {} }
      },
      error: (line) => errors.push(line),
      setExitCode: () => {},
    },
  )

  expect(errors).toEqual([])
  const client = new Client({ name: 'hosted-policy-test', version: '1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await served!.server.connect(serverTransport)
  await client.connect(clientTransport)
  expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(['hosted-read'])
  await client.close()
  await served!.close()
})

test('--tree refuses a hosted-only policy owner with the registration remedy', async () => {
  const errors: string[] = []
  await mcpConnectCommand(
    'hosted-server',
    { policy: 'reader', project: 'hosted-project', tree: '/tree' },
    {
      resolveTarget: async () => ({
        kind: 'resolved',
        project: 'hosted-project',
        owner: {
          recordId: 'hosted-project-id',
          spaceId: 'hosted-space-id',
          name: 'hosted-project',
          policy: {},
          declarations: [],
        },
        launch: { kind: 'http', url: 'https://hosted.example.test/mcp', headers: {}, secretPaths: [] },
      }),
      projectByName: () => null,
      connect: async () => {
        throw new Error('connect must not run')
      },
      error: (line) => errors.push(line),
      setExitCode: () => {},
    },
  )

  expect(errors).toEqual([
    `MCP connect for hosted-server could not start: --tree requires project hosted-project to be registered on this machine; cleared by: ${PLATFORM_SLUG} project add <path> --name hosted-project`,
  ])
})

test('policy refuses a project-relative declared command before any resolved env reaches connect', async () => {
  const main = mkdtempSync(join(tmpdir(), 'mcp-connect-relative-main-'))
  const tree = mkdtempSync(join(tmpdir(), 'mcp-connect-relative-tree-'))
  const fakeValue = 'fixture-env-value'
  const launches: unknown[] = []
  const errors: string[] = []
  await mcpConnectCommand(
    'fixture',
    { policy: 'writer', project: 'fixture', tree },
    {
      resolveTarget: async () => ({
        kind: 'resolved',
        project: 'fixture',
        launch: {
          kind: 'stdio',
          command: './fixture-server',
          args: [],
          env: { FIXTURE_TOKEN: fakeValue },
        },
      }),
      projectByName: () => ({ name: 'fixture', path: main, settings: {} }),
      authorizeTree: (candidate) => candidate,
      connect: async (launch) => {
        launches.push(launch)
        throw new Error('connect must not run')
      },
      error: (line) => errors.push(line),
      setExitCode: () => {},
    },
  )
  expect(launches).toEqual([])
  expect(errors).toHaveLength(1)
  expect(errors[0]).toContain('may not use a project-relative command with --policy')
  expect(errors[0]).not.toContain(fakeValue)
})

test('startup errors redact every token returned by the in-process auth provider', async () => {
  const fakeValue = 'fixture-reread-token'
  const errors: string[] = []
  await mcpConnectCommand(
    'fixture',
    { policy: 'reader', project: 'fixture', tree: '/fixture-tree' },
    {
      resolveTarget: async () => ({
        kind: 'resolved',
        project: 'fixture',
        launch: {
          kind: 'http',
          url: 'https://fixture.test/mcp',
          headers: { Authorization: 'Bearer fixture-initial-token' },
          secretPaths: ['fixture/mcp/token'],
          auth: { header: 'Authorization', path: 'fixture/mcp/token' },
        },
      }),
      readConfig: async () => fakeValue,
      projectByName: () => ({
        name: 'fixture',
        path: '/fixture',
        settings: { mcp: { reader_tools: { fixture: ['fixture-tool'] } } },
      }),
      authorizeTree: (candidate) => candidate,
      connect: async (launch) => {
        const token = await launch.authProvider?.token()
        throw new Error(`remote echoed ${token}`)
      },
      error: (line) => errors.push(line),
      setExitCode: () => {},
    },
  )
  expect(errors).toEqual(['MCP connect for fixture could not start: remote echoed [redacted]'])
  expect(errors.join('\n')).not.toContain(fakeValue)
})

test('downstream close closes the upstream client and retained stdio handle', async () => {
  let closeUpstream: (() => void) | undefined
  const upstreamClosed = new Promise<void>((resolve) => (closeUpstream = resolve))
  let closeHandle: (() => void) | undefined
  const handleClosed = new Promise<void>((resolve) => (closeHandle = resolve))
  await mcpConnectCommand(
    'fixture',
    {},
    {
      resolveTarget: async () => ({
        kind: 'resolved',
        project: 'fixture',
        launch: { kind: 'stdio', command: 'fixture-mcp', args: [], env: {} },
      }),
      projectByName: () => ({ name: 'fixture', path: '/fixture', settings: {} }),
      connect: async () => ({
        client: { getServerCapabilities: () => ({}) } as never,
        close: async () => closeUpstream?.(),
      }),
      serve: (_proxy, onClose) => {
        onClose()
        return {
          close: async () => {
            closeHandle?.()
          },
        }
      },
      setExitCode: () => {},
    },
  )
  await upstreamClosed
  await handleClosed
})

test('request failures redact both connected and refreshed auth values', async () => {
  const connectedValue = 'fixture-connected-value'
  const refreshedValue = 'fixture-refreshed-value'
  let auth: { onUnauthorized?: (response: never) => Promise<void> } | undefined
  let served: McpConnectProxy | undefined
  let reads = 0
  await mcpConnectCommand(
    'fixture',
    { policy: 'reader', project: 'fixture', tree: '/fixture-tree' },
    {
      resolveTarget: async () => ({
        kind: 'resolved',
        project: 'fixture',
        launch: {
          kind: 'http',
          url: 'https://fixture.test/mcp',
          headers: { Authorization: `Bearer ${connectedValue}` },
          secretPaths: ['fixture/mcp/token'],
          auth: { header: 'Authorization', path: 'fixture/mcp/token' },
        },
      }),
      readConfig: async () => (reads++ === 0 ? connectedValue : refreshedValue),
      projectByName: () => ({
        name: 'fixture',
        path: '/fixture',
        settings: { mcp: { reader_tools: { fixture: ['fixture-tool'] } } },
      }),
      authorizeTree: (candidate) => candidate,
      environment: {},
      connect: async (launch) => {
        auth = launch.authProvider as typeof auth
        await launch.authProvider?.token()
        return {
          client: {
            getServerCapabilities: () => ({ tools: {}, resources: {} }),
            listTools: async () => ({
              tools: [{ name: 'fixture-tool', inputSchema: { type: 'object' } }],
            }),
            callTool: async () => {
              throw Object.assign(new Error(`upstream echoed ${connectedValue}`), {
                data: { detail: connectedValue },
              })
            },
            listResources: async () => ({ resources: [] }),
            listResourceTemplates: async () => ({ resourceTemplates: [] }),
            readResource: async () => {
              throw new Error(`upstream echoed ${refreshedValue}`)
            },
          } as never,
          close: async () => {},
        }
      },
      serve: (proxy) => {
        served = proxy
        return { close: async () => {} }
      },
      setExitCode: () => {},
    },
  )

  const client = new Client({ name: 'redaction-test', version: '1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await served!.server.connect(serverTransport)
  await client.connect(clientTransport)
  try {
    const toolError = await client.callTool({ name: 'fixture-tool', arguments: {} }).then(
      () => undefined,
      (error) => error as Error & { data?: unknown },
    )
    const renderedToolError = JSON.stringify({
      message: toolError?.message,
      data: toolError?.data,
    })
    expect(renderedToolError).toContain('[redacted]')
    expect(renderedToolError).not.toContain(connectedValue)

    await auth?.onUnauthorized?.({} as never)
    const resourceError = await client.readResource({ uri: 'fixture://docs' }).then(
      () => '',
      (error) => String(error),
    )
    expect(resourceError).toContain('[redacted]')
    expect(resourceError).not.toContain(refreshedValue)
  } finally {
    await client.close()
    await served!.close()
  }
})

test('warns once when the upstream advertises an unrelayed capability', async () => {
  const warnings: string[] = []
  await mcpConnectCommand(
    'fixture',
    {},
    {
      resolveTarget: async () => ({
        kind: 'resolved',
        project: 'fixture',
        launch: { kind: 'stdio', command: 'fixture-mcp', args: [], env: {} },
      }),
      projectByName: () => ({ name: 'fixture', path: '/fixture', settings: {} }),
      connect: async () => ({
        client: { getServerCapabilities: () => ({ prompts: {} }) } as never,
        close: async () => {},
      }),
      serve: () => ({ close: async () => {} }),
      warn: (line) => warnings.push(line),
      setExitCode: () => {},
    },
  )
  expect(warnings).toEqual([
    'MCP server "fixture" advertises capabilities mcp connect does not relay: prompts',
  ])
  expect(unsupportedCapabilities({ prompts: {}, sampling: {}, elicitation: {} } as never)).toEqual([
    'prompts',
    'sampling',
    'elicitation',
  ])
})
