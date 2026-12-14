import { expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { relayProjectMcpSelection } from '../run/run-mcp-launch-scope.ts'
import {
  connectMcpRelay,
  MCP_RELAY_MAX_LIVE_CHILDREN_PER_SERVER,
  mcpRelayPreamble,
  startMcpRelayLoopback,
} from './mcp-relay.ts'

const RUN_TOKEN = 'fixture-run-token'

test('the relay client refusal names its endpoint and re-dispatch remedy', async () => {
  const previousUrl = process.env.BOTTEGA_MCP_RELAY_URL
  const previousToken = process.env.BOTTEGA_RUN_TOKEN
  process.env.BOTTEGA_MCP_RELAY_URL = 'not-a-url'
  process.env.BOTTEGA_RUN_TOKEN = RUN_TOKEN
  try {
    await expect(connectMcpRelay('fixture')).rejects.toThrow(
      'BOTTEGA_MCP_RELAY_URL must name a tcp://127.0.0.1:<port> endpoint; re-dispatch the run from current main',
    )
  } finally {
    if (previousUrl === undefined) delete process.env.BOTTEGA_MCP_RELAY_URL
    else process.env.BOTTEGA_MCP_RELAY_URL = previousUrl
    if (previousToken === undefined) delete process.env.BOTTEGA_RUN_TOKEN
    else process.env.BOTTEGA_RUN_TOKEN = previousToken
  }
})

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

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('timed out waiting for relay fixture')
}

test('the relay rejects bad tokens and unknown servers before spawning', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-relay-auth-'))
  const marker = join(root, 'started')
  const relay = await startMcpRelayLoopback('run-fixture', RUN_TOKEN, {
    fixture: {
      command: process.execPath,
      args: [
        '-e',
        `require('node:fs').writeFileSync(${JSON.stringify(marker)},'started');process.stdin.resume()`,
      ],
    },
  })
  try {
    const badToken = await connect(relay.url)
    const badTokenClose = closed(badToken)
    badToken.write(mcpRelayPreamble('wrong-token', 'fixture'))
    await badTokenClose
    expect(existsSync(marker)).toBeFalse()

    const unknown = await connect(relay.url)
    const unknownClose = closed(unknown)
    unknown.write(mcpRelayPreamble(RUN_TOKEN, 'missing'))
    await unknownClose
    expect(existsSync(marker)).toBeFalse()
  } finally {
    await relay.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a __proto__ selection cannot make an unknown relay server resolve', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-relay-prototype-'))
  const marker = join(root, 'started')
  const command = join(root, 'server')
  writeFileSync(
    command,
    `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)},'started')\n`,
  )
  chmodSync(command, 0o700)
  const proxy = {
    command,
    args: ['mcp', 'connect', '__proto__'],
  }
  const relayed = relayProjectMcpSelection({
    kind: 'reader',
    servers: Object.fromEntries([['__proto__', proxy]]),
    withheld: [],
  })
  const relay = await startMcpRelayLoopback('run-fixture', RUN_TOKEN, relayed.hostServers)
  try {
    const socket = await connect(relay.url)
    const didClose = closed(socket)
    socket.write(mcpRelayPreamble(RUN_TOKEN, 'missing'))
    await didClose
    expect(existsSync(marker)).toBeFalse()
  } finally {
    await relay.close()
    rmSync(root, { recursive: true, force: true })
  }
})
test('the relay caps live children per server and admits another after one exits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-relay-cap-'))
  const marker = join(root, 'starts')
  const relay = await startMcpRelayLoopback('run-fixture', RUN_TOKEN, {
    fixture: {
      command: process.execPath,
      args: [
        '-e',
        `const fs=require('node:fs');fs.appendFileSync(${JSON.stringify(marker)},'start\\n');process.stdin.resume()`,
      ],
    },
  })
  const admitted: Socket[] = []
  try {
    for (let index = 0; index < MCP_RELAY_MAX_LIVE_CHILDREN_PER_SERVER; index += 1) {
      const socket = await connect(relay.url)
      socket.write(mcpRelayPreamble(RUN_TOKEN, 'fixture'))
      admitted.push(socket)
    }
    await waitFor(
      () =>
        existsSync(marker) && readFileSync(marker, 'utf8').split('\n').filter(Boolean).length === 2,
    )

    const refused = await connect(relay.url)
    const refusedClose = closed(refused)
    refused.write(mcpRelayPreamble(RUN_TOKEN, 'fixture'))
    await refusedClose
    expect(readFileSync(marker, 'utf8').split('\n').filter(Boolean)).toHaveLength(2)

    admitted.shift()!.destroy()
    // The child may exit on stdin end before any signal, so admission is the only signal
    // that its slot is free.
    const starts = () => readFileSync(marker, 'utf8').split('\n').filter(Boolean).length
    for (let attempt = 0; attempt < 100 && starts() < 3; attempt += 1) {
      const replacement = await connect(relay.url)
      admitted.push(replacement)
      const replacementClosed = closed(replacement).then(() => true)
      replacement.write(mcpRelayPreamble(RUN_TOKEN, 'fixture'))
      await Promise.race([replacementClosed, new Promise((resolve) => setTimeout(resolve, 20))])
    }
    await waitFor(() => starts() === 3)
  } finally {
    for (const socket of admitted) socket.destroy()
    await relay.close()
    rmSync(root, { recursive: true, force: true })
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

test('the relay redacts a host child credential before forwarding stderr', async () => {
  const written: string[] = []
  const originalWrite = process.stderr.write
  process.stderr.write = ((chunk: string | Uint8Array) => {
    written.push(Buffer.from(chunk).toString('utf8'))
    return true
  }) as typeof process.stderr.write
  const relay = await startMcpRelayLoopback('run-fixture', RUN_TOKEN, {
    fixture: {
      command: process.execPath,
      args: ['-e', 'process.stderr.write(process.env.BOTTEGA_RUN_TOKEN);process.stdin.resume()'],
    },
  })
  const socket = await connect(relay.url)
  try {
    socket.write(mcpRelayPreamble(RUN_TOKEN, 'fixture'))
    await waitFor(() => written.join('').includes('[redacted]'))
    expect(written.join('')).not.toContain(RUN_TOKEN)
  } finally {
    process.stderr.write = originalWrite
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
