import { expect, test } from 'bun:test'
import type { McpServerDeclaration } from '../../../shared/mcp-server-resolver.ts'
import type { RecordProject } from '../../../shared/record-project-contract.ts'
import type { RecordApiClient } from '../record/record-api-client.ts'
import {
  readHostedDeclaredMcpOwners,
  readMachineDeclaredMcpSelection,
} from './settings-machine-hosted-mcp.ts'

function hostedProject(name: string, spaceId: string): RecordProject {
  return {
    id: crypto.randomUUID(),
    spaceId,
    spaceName: spaceId,
    name,
    keyPrefixes: [],
    stack: null,
    managedContext: false,
    landingBranch: null,
    color: null,
    colorDark: null,
    retiredAt: null,
    settings: {
      mcpServer: `${name}-primary`,
      mcp: {
        reader_tools: { [name]: [`${name}-read`] },
        writer_tools: { [name]: [`${name}-write`] },
        servers: [
          {
            name,
            kind: 'stdio',
            command: `${name}-mcp`,
            args: [],
            env: {},
            headers: {},
            sessions: 'project',
          },
        ],
      },
    },
  }
}

function declaration(name: string): McpServerDeclaration {
  return {
    name,
    kind: 'stdio',
    command: `${name}-mcp`,
    args: [],
    env: {},
    headers: {},
    sessions: 'project',
  }
}

test('reads declarations from every readable space through the project client', async () => {
  const rows = {
    'space-a': [hostedProject('starship', 'space-a')],
    'space-b': [hostedProject('alephbeis', 'space-b')],
  }
  const client: Pick<RecordApiClient, 'whoami' | 'listProjects'> = {
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: 'space-a',
      personalSpaceId: null,
      memberships: [
        { space_id: 'space-a', slug: 'a', permission: 'read' },
        { space_id: 'space-b', slug: 'b', permission: 'write' },
      ],
    }),
    listProjects: async ({ destinationSpaceId }) => rows[destinationSpaceId as keyof typeof rows],
  }

  const owners = await readHostedDeclaredMcpOwners(client)
  expect(owners.map(({ name }) => name)).toEqual([
    'starship',
    'alephbeis',
  ])
  expect(owners[0]?.policy).toEqual({
    mcpServer: 'starship-primary',
    readerTools: { starship: ['starship-read'] },
    writerTools: { starship: ['starship-write'] },
  })
})

test('a failed hosted read keeps the local declaration selection and names the remedy', async () => {
  const local = [
    {
      recordId: 'stopal-id',
      spaceId: 'space-a',
      name: 'stopal',
      declarations: [declaration('stopal')],
    },
  ]
  const result = await readMachineDeclaredMcpSelection(local, { verdict: 'hosted' }, async () => {
    throw new Error('hosted project read unavailable')
  })

  expect(result.selection.renderable.map(({ server }) => server.name)).toEqual(['stopal'])
  expect(result.hostedReadFailure).toContain('hosted project read unavailable')
  expect(result.hostedReadFailure).toContain('record sign-in --email <email>')
  expect(result.hostedReadFailure).toContain('machine settings apply')
})

test('a local-authoritative install keeps local declarations without a hosted read', async () => {
  let read = false
  const result = await readMachineDeclaredMcpSelection(
    [
      {
        recordId: 'stopal-id',
        spaceId: null,
        name: 'stopal',
        declarations: [declaration('stopal')],
      },
    ],
    { verdict: 'local-authoritative' },
    async () => {
      read = true
      return []
    },
  )

  expect(read).toBe(false)
  expect(result.selection.renderable.map(({ server }) => server.name)).toEqual(['stopal'])
  expect(result.hostedReadFailure).toBeNull()
})
