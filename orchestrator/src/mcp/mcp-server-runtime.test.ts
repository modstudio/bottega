import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { ConfigClientError } from '../../../shared/config-client.ts'
import { ConfigValueMissingError } from '../../../shared/config-store-read.ts'
import type { McpServerDeclaration } from '../../../shared/mcp-server-resolver.ts'
import { resolveRuntimeMcpServer, runtimeMcpConfigValue } from './mcp-server-runtime.ts'

test('MCP config reads map a missing value to undefined', async () => {
  await expect(
    runtimeMcpConfigValue('fixture/mcp/token', 'fixture', async () => {
      throw new ConfigValueMissingError('fixture/mcp/token')
    }),
  ).resolves.toBeUndefined()
})

test('MCP config reads propagate a not-configured client error', async () => {
  const error = await runtimeMcpConfigValue('fixture/mcp/token', 'fixture', async () => {
    throw new ConfigClientError('not-configured', '/v1/config')
  }).catch((cause: unknown) => cause)

  expect(error).toBeInstanceOf(ConfigClientError)
})

test('MCP resolution refuses a server name declared by two projects', async () => {
  const declaration: McpServerDeclaration = {
    name: 'shared',
    kind: 'http',
    url: 'fixture/mcp/url',
    headers: {},
    sessions: 'project',
  }
  const resolution = await resolveRuntimeMcpServer('shared', {
    declarations: () => [
      { declaration, project: 'alpha' },
      { declaration, project: 'beta' },
    ],
  })

  expect(resolution).toMatchObject({ kind: 'refused' })
  if (resolution.kind !== 'refused') throw new Error('expected a refusal')
  expect(resolution.message).toContain('alpha, beta')
  expect(resolution.message).toContain(`${PLATFORM_SLUG} project set`)
})
