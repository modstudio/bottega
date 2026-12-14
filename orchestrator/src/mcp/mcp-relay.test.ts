import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ASK_AUTH_PREAMBLE_MAX_BYTES } from '../ask/ask-loopback-auth.ts'
import { mcpRelayPreamble, startMcpRelayLoopback } from './mcp-relay.ts'

const RUN_TOKEN = 'fixture-run-token'

async function connect(url: string): Promise<Socket> {
  const endpoint = new URL(url)
  const socket = createConnection({ host: endpoint.hostname, port: Number(endpoint.port) })
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  return socket
}

function closed(socket: Socket): Promise<void> {
  return new Promise((resolve) => socket.once('close', () => resolve()))
}

test('the relay rejects bad tokens, unknown servers, and oversized or late preambles', async () => {
  const relay = await startMcpRelayLoopback('run-fixture', RUN_TOKEN, {})
  try {
    for (const payload of [
      mcpRelayPreamble('wrong-token', 'missing'),
      mcpRelayPreamble(RUN_TOKEN, 'missing'),
      'x'.repeat(ASK_AUTH_PREAMBLE_MAX_BYTES + 1),
    ]) {
      const socket = await connect(relay.url)
      const didClose = closed(socket)
      socket.write(payload)
      await didClose
    }
    const late = await connect(relay.url)
    await closed(late)
  } finally {
    await relay.close()
  }
})

test('an authenticated relay pipes MCP bytes to and from its host child', async () => {
  const relay = await startMcpRelayLoopback('run-fixture', RUN_TOKEN, {
    fixture: { command: '/bin/cat', args: [] },
  })
  const socket = await connect(relay.url)
  try {
    const response = new Promise<string>((resolve) =>
      socket.once('data', (chunk) => resolve(chunk.toString('utf8'))),
    )
    socket.write(`${mcpRelayPreamble(RUN_TOKEN, 'fixture')}{"jsonrpc":"2.0","id":1}\n`)
    expect(await response).toBe('{"jsonrpc":"2.0","id":1}\n')
  } finally {
    socket.destroy()
    await relay.close()
  }
})

test('closing the relay kills an authenticated server child', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-relay-close-'))
  const marker = join(root, 'stopped')
  const relay = await startMcpRelayLoopback('run-fixture', RUN_TOKEN, {
    fixture: {
      command: process.execPath,
      args: [
        '-e',
        `process.on('SIGTERM',()=>{require('node:fs').writeFileSync(${JSON.stringify(marker)},'stopped');process.exit(0)});process.stdin.resume()`,
      ],
    },
  })
  const socket = await connect(relay.url)
  try {
    socket.write(mcpRelayPreamble(RUN_TOKEN, 'fixture'))
    await new Promise((resolve) => setTimeout(resolve, 50))
    await relay.close()
    for (let attempt = 0; attempt < 20 && !existsSync(marker); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(existsSync(marker)).toBeTrue()
  } finally {
    socket.destroy()
    rmSync(root, { recursive: true, force: true })
  }
})

test('the credential-free relay client module does not import stores or configuration', () => {
  const source = readFileSync(join(import.meta.dir, 'mcp-relay.ts'), 'utf8')
  expect(source).not.toContain('/database/')
  expect(source).not.toContain('/config/')
  expect(source).not.toContain('mcp-probe')
})
