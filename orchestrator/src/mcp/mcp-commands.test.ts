import { expect, test } from 'bun:test'
import { mcpHeadersCommand } from './mcp-commands.ts'

test('headers uses its argument and emits only the JSON header object', async () => {
  const output: string[] = []
  await mcpHeadersCommand(
    'fixture',
    { log: (value) => output.push(value) },
    {
      environment: {},
      resolve: async (name) => {
        expect(name).toBe('fixture')
        return {
          kind: 'resolved',
          launch: {
            kind: 'http',
            url: 'https://fixture.test/mcp',
            headers: { Authorization: 'Bearer opaque-value' },
            secretPaths: ['fixture/mcp/token'],
          },
        }
      },
    },
  )
  expect(JSON.parse(output.join(''))).toEqual({ Authorization: 'Bearer opaque-value' })
})

test('headers falls back to the Claude Code server environment name', async () => {
  let selected = ''
  await mcpHeadersCommand(
    undefined,
    { log: () => {} },
    {
      environment: { CLAUDE_CODE_MCP_SERVER_NAME: 'fixture' },
      resolve: async (name) => {
        selected = name
        return {
          kind: 'resolved',
          launch: { kind: 'http', url: 'https://fixture.test', headers: {}, secretPaths: [] },
        }
      },
    },
  )
  expect(selected).toBe('fixture')
})
