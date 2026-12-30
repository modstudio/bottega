import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { createDocsMcpServer } from '../../src/mcp/mcp.ts'

export async function withDocsMcpClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const server = createDocsMcpServer({ registerSchemaReload: () => {} })
  const client = new Client({ name: 'docs-space-test', version: '1' })
  const [caller, endpoint] = InMemoryTransport.createLinkedPair()
  await server.connect(endpoint)
  await client.connect(caller)
  try {
    return await run(client)
  } finally {
    await client.close()
    await server.close()
  }
}
