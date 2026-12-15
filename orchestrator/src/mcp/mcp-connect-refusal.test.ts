import { expect, test } from 'bun:test'
import { mcpConnectCommand } from './mcp-connect.ts'

test('a refused loopback HTTP server is reported at a URL without credentials or query', async () => {
  const errors: string[] = []
  await mcpConnectCommand(
    'fixture-dev',
    {},
    {
      resolveTarget: async () => ({
        kind: 'resolved',
        project: 'fixture',
        launch: {
          kind: 'http',
          url: 'http://fixture-user:fixture-password@localhost:8000/mcp/fixture-dev?mode=fixture',
          headers: {},
          secretPaths: [],
        },
      }),
      projectByName: () => ({ name: 'fixture', path: '/fixture', settings: {} }),
      environment: {},
      connect: async () => {
        throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
      },
      error: (line) => errors.push(line),
      setExitCode: () => {},
    },
  )
  expect(errors).toEqual([
    'MCP connect for fixture-dev could not start: fixture-dev is not running at http://localhost:8000/mcp/fixture-dev',
  ])
})

test('a refused non-loopback HTTPS server is not reported as not running locally', async () => {
  const errors: string[] = []
  await mcpConnectCommand(
    'fixture-remote',
    {},
    {
      resolveTarget: async () => ({
        kind: 'resolved',
        project: 'fixture',
        launch: {
          kind: 'http',
          url: 'https://mcp.example.test/mcp/fixture-remote',
          headers: {},
          secretPaths: [],
        },
      }),
      projectByName: () => ({ name: 'fixture', path: '/fixture', settings: {} }),
      environment: {},
      connect: async () => {
        throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
      },
      error: (line) => errors.push(line),
      setExitCode: () => {},
    },
  )
  expect(errors).toEqual(['MCP connect for fixture-remote could not start: fetch failed'])
  expect(errors[0]).not.toContain('is not running at')
})
