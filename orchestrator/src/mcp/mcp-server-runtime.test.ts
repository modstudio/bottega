import { expect, test } from 'bun:test'
import { ConfigClientError } from '../../../shared/config-client.ts'
import { RECORD_SIGN_IN_REMEDY } from '../../../shared/record-remedies.ts'
import { runtimeMcpConfigValue } from './mcp-server-runtime.ts'

test('MCP config reads preserve a missing record session as a sign-in refusal', async () => {
  const error = await runtimeMcpConfigValue('fixture/mcp/token', 'fixture', async () => {
    throw new ConfigClientError('not-configured', '/v1/config')
  }).catch((cause: unknown) => cause)

  expect(error).toBeInstanceOf(ConfigClientError)
  expect((error as Error).message).toContain(RECORD_SIGN_IN_REMEDY)
  expect((error as Error).message).not.toContain('config set')
})
