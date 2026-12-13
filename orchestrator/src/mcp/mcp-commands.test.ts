import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { mcpHeadersCommand } from './mcp-commands.ts'

test('headers uses its argument and emits only the JSON header object', async () => {
  const output: string[] = []
  const processArguments = [...process.argv]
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
            url: 'https://fixture.test/mcp',
            headers: { Authorization: 'Bearer opaque-value' },
          },
        }
      },
    },
  )
  expect(JSON.parse(output.join(''))).toEqual({ Authorization: 'Bearer opaque-value' })
  expect(process.argv).toEqual(processArguments)
  expect(process.argv).not.toContain('opaque-value')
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
        return { kind: 'resolved', launch: { url: 'https://fixture.test', headers: {} } }
      },
    },
  )
  expect(selected).toBe('fixture')
})

test('headers preserves a missing-path refusal and remedy', async () => {
  await expect(
    mcpHeadersCommand(
      'fixture',
      { log: () => {} },
      {
        resolve: async () => ({
          kind: 'refused',
          path: 'fixture/mcp/token',
          message: `config fixture/mcp/token is missing; run ${PLATFORM_SLUG} config set fixture/mcp/token`,
        }),
      },
    ),
  ).rejects.toThrow(
    `fixture/mcp/token is missing; run ${PLATFORM_SLUG} config set fixture/mcp/token`,
  )
})
