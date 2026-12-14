import { expect, test } from 'bun:test'
import { createConnection, type Socket } from 'node:net'
import { addRun } from '../../test/fixtures/store.ts'
import { startAskLoopback } from './ask.ts'
import { RUN_LOOPBACK_PREAMBLE_MAX_BYTES } from '../loopback/run-loopback.ts'
import { askAuthPreamble } from './ask-loopback-auth.ts'

const TOKEN = 'run-token-for-test'

function closed(socket: Socket): Promise<void> {
  return new Promise((resolve) => socket.once('close', () => resolve()))
}

async function connect(port: number): Promise<Socket> {
  const socket = createConnection({ host: '127.0.0.1', port })
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  return socket
}

function mcpMessages(): string {
  const initialize = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'ask-auth-test', version: '1' },
    },
  })
  const initialized = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
  const toolsList = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  return `${initialize}\n${initialized}\n${toolsList}\n`
}

async function expectLoopbackRefusal(port: number, preamble = ''): Promise<void> {
  const socket = await connect(port)
  let received = ''
  socket.on('data', (chunk) => {
    received += chunk.toString()
  })
  try {
    const didClose = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('refused connection did not close')), 500)
      socket.once('close', () => {
        clearTimeout(timeout)
        resolve()
      })
    })
    socket.write(`${preamble}${mcpMessages()}`)
    await didClose
    expect(received).toBe('')
    expect(received).not.toContain('"id":2')
  } finally {
    socket.destroy()
  }
}

test('the real loopback refuses invalid authentication before tools/list', async () => {
  const run = addRun({ agent: 'codex', job: 'implement', status: 'running' })
  const loopback = await startAskLoopback(run, TOKEN)
  if (loopback.kind !== 'stdio-loopback') throw new Error('expected a stdio loopback')
  const port = Number(new URL(loopback.url).port)
  try {
    await expectLoopbackRefusal(port)
    await expectLoopbackRefusal(port, askAuthPreamble('wrong-token'))
    await expectLoopbackRefusal(port, 'x'.repeat(RUN_LOOPBACK_PREAMBLE_MAX_BYTES + 1))
    const late = await connect(port)
    await closed(late)
  } finally {
    await loopback.close()
  }
})

test('a valid preamble followed by MCP bytes in one write reaches tools/list', async () => {
  const run = addRun({ agent: 'codex', job: 'implement', status: 'running' })
  const loopback = await startAskLoopback(run, TOKEN)
  if (loopback.kind !== 'stdio-loopback') throw new Error('expected a stdio loopback')
  const port = Number(new URL(loopback.url).port)
  const socket = await connect(port)
  let received = ''
  socket.on('data', (chunk) => {
    received += chunk.toString()
  })
  try {
    socket.write(`${askAuthPreamble(TOKEN)}${mcpMessages()}`)
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('tools/list response timed out')), 500)
      const poll = () => {
        const response = received
          .split('\n')
          .some((line) => line.includes('"id":2') && line.includes('"tools"'))
        if (response) {
          clearTimeout(timeout)
          resolve()
        } else setTimeout(poll, 5)
      }
      poll()
    })
    expect(received).toContain('"tools"')
  } finally {
    socket.destroy()
    await loopback.close()
  }
})
