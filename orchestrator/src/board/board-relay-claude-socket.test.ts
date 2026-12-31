import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection, createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  claudeSocketBoardRelay,
  REGISTRY_STATUSES,
  registryEntry,
} from './board-relay-claude-socket.ts'

const roots: string[] = []
const servers: Server[] = []

test('registry entries preserve each known status and normalize shell or missing status', () => {
  const entry = {
    sessionId: 'reader',
    messagingSocketPath: '/target.sock',
    pid: 1234,
    procStart: '5',
  }
  for (const status of REGISTRY_STATUSES)
    expect(registryEntry({ ...entry, status })?.status).toBe(status)
  expect(registryEntry({ ...entry, status: 'shell' })?.status).toBeNull()
  expect(registryEntry(entry)?.status).toBeNull()
})

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'board-relay-socket-'))
  roots.push(root)
  const sessionsDirectory = join(root, 'sessions')
  const replyDirectory = join(root, 'reply')
  mkdirSync(sessionsDirectory)
  const socketPath = join(root, 'target.sock')
  const pid = 1234
  writeFileSync(
    join(sessionsDirectory, `${pid}.json`),
    JSON.stringify({ sessionId: 'reader', messagingSocketPath: socketPath, pid, procStart: '5' }),
  )
  writeFileSync(
    join(sessionsDirectory, `${pid}.fixture.key`),
    JSON.stringify({ peerToken: 'fixture-peer-token', procStart: '5' }),
  )
  const port = (overrides: Record<string, unknown> = {}) =>
    claudeSocketBoardRelay({
      env: { HOME: root, BOTTEGA_STATE_HOME: join(root, 'state') },
      dependencies: {
        sessionsDirectory,
        replyDirectory,
        exists: () => true,
        pidExists: () => true,
        statusTimeoutMs: 30,
        ...overrides,
      },
    })
  return { port, sessionsDirectory, socketPath }
}

async function fakeTarget(
  socketPath: string,
  status: 'delivered' | 'held' | 'denied' | null,
): Promise<Server> {
  const server = createServer((socket) => {
    let body = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      body += chunk
    })
    socket.on('end', () => {
      if (status === null) return
      const frame = JSON.parse(body.trim().split('\n')[1]!) as {
        msg_id: string
        from: string
      }
      const reply = createConnection(frame.from.slice('uds:'.length))
      reply.on('connect', () =>
        reply.end(
          `${JSON.stringify({
            type: 'control',
            action: 'peer_message_status',
            status,
            orig_msg_id: frame.msg_id,
            msgV: 1,
            msg_id: 'fixture-status-id',
          })}\n`,
        ),
      )
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, resolve)
  })
  servers.push(server)
  return server
}

for (const status of ['delivered', 'held', 'denied'] as const) {
  test(`socket adapter returns ${status} only after the matching control frame`, async () => {
    const { port, socketPath } = fixture()
    await fakeTarget(socketPath, status)
    await expect(port().deliver({ session: 'reader', notice: 'hello' })).resolves.toBe(status)
  })
}

test('socket adapter falls back when no status arrives', async () => {
  const { port, socketPath } = fixture()
  await fakeTarget(socketPath, null)
  await expect(port().deliver({ session: 'reader', notice: 'hello' })).resolves.toBe('no-status')
})

test('socket adapter rejects stale registry entries before connecting', async () => {
  const { port, socketPath } = fixture()
  await fakeTarget(socketPath, 'delivered')
  await expect(
    port({ pidExists: () => false }).deliver({ session: 'reader', notice: 'hello' }),
  ).resolves.toBe('socket-error')
  await expect(
    port({ pidExists: () => true }).deliver({ session: 'reader', notice: 'hello' }),
  ).resolves.toBe('delivered')
})

test('socket adapter falls back on a target socket error', async () => {
  const { port } = fixture()
  await expect(port().deliver({ session: 'reader', notice: 'hello' })).resolves.toBe('socket-error')
})
