import { afterEach, expect, test } from 'bun:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { WORKER_MCP_SERVER_NAME } from '../../../shared/brand.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { BOARD_CONTEXT_LINE } from '../../../shared/board-purpose.ts'
import { postNotice } from '../board/board-service.ts'
import { createAskMcpServer } from './ask.ts'

afterEach(() => {
  delete process.env.BOTTEGA_RECORD_API_URL
})

test('check_orchestrator_messages carries one boundary line for one or several notices', async () => {
  for (const count of [1, 3]) {
    const run = addRun({ agent: 'codex', job: 'implement', status: 'running' })
    for (let index = 0; index < count; index += 1) {
      postNotice(
        { audience: `run:${run}`, title: `Notice ${index}`, body: `body ${index}` },
        {},
        Date.now() + index,
      )
    }
    const server = createAskMcpServer(run, '')
    const client = new Client({
      name: `${WORKER_MCP_SERVER_NAME}-board-context-test`,
      version: '1',
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    try {
      const result = await client.callTool({ name: 'check_orchestrator_messages', arguments: {} })
      const text = (result.content as { type: 'text'; text: string }[])[0]!.text
      expect(text.split(BOARD_CONTEXT_LINE)).toHaveLength(2)
    } finally {
      await client.close()
      await server.close()
    }
  }
})
