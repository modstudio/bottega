import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import type { RegisteredProject } from './projects.ts'
import { withTrackerConnection } from './tracker-connection.ts'

const project = {
  name: 'starship',
  settings: { mcpServer: 'starship' },
} as unknown as RegisteredProject

test('tracker connection preserves the shared resolver missing-path refusal', async () => {
  await expect(
    withTrackerConnection(project, async () => undefined, {
      resolveServer: async () => ({
        kind: 'refused',
        path: 'starship/mcp/token',
        message: `config starship/mcp/token is missing; run ${PLATFORM_SLUG} config set starship/mcp/token`,
      }),
    }),
  ).rejects.toThrow('starship/mcp/token')
})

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
