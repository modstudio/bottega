import { expect, test } from 'bun:test'
import type { RegisteredProject } from './projects.ts'
import { withTrackerConnection } from './tracker-connection.ts'

const project = {
  name: 'starship',
  settings: { mcpServer: 'starship' },
} as unknown as RegisteredProject

test('tracker connection derives its HTTP launch and bearer from the shared resolution', async () => {
  const connections: Array<{ url: string; token: string }> = []
  const value = await withTrackerConnection(project, async () => 'read', {
    resolveServer: async () => ({
      kind: 'resolved',
      launch: {
        kind: 'http',
        url: 'https://starship.example.test/mcp',
        headers: { Authorization: 'Bearer named-fake-tracker-token' },
        secretPaths: ['starship/mcp/token'],
        auth: { header: 'Authorization', path: 'starship/mcp/token' },
      },
    }),
    connect: async (url, token) => {
      connections.push({ url, token })
      return { close: async () => {} } as never
    },
  })
  expect(value).toBe('read')
  expect(connections).toEqual([
    {
      url: 'https://starship.example.test/mcp',
      token: 'named-fake-tracker-token',
    },
  ])
})
