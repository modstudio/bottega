// concern: board-relay-claude-socket
/** Owns the unofficial Claude inbox frame and registry discovery so protocol changes stay isolated here. */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pidAlive } from '../../../shared/process-identity.ts'
import { concernStateDirectory } from '../../../shared/state-directory.ts'
import type { BoardRelayDeliveryPort, BoardRelayDeliveryStatus } from './board-relay-delivery.ts'

export const REGISTRY_STATUSES = ['busy', 'waiting', 'idle'] as const
export type RegistryStatus = (typeof REGISTRY_STATUSES)[number]

export type RegistryEntry = {
  sessionId: string
  messagingSocketPath: string
  pid: number
  procStart: string
  /** The session's known status, or null when missing or unrecognized. */
  status: RegistryStatus | null
  /** When the status last changed, in epoch milliseconds; null when the entry does not say. */
  statusUpdatedAt: number | null
}

type ClaudeRelayDependencies = {
  sessionsDirectory: string
  replyDirectory: string
  exists: (path: string) => boolean
  pidExists: (pid: number) => boolean
  statusTimeoutMs: number
}

export function claudeSessionsDirectory(env: Record<string, string | undefined>): string {
  return join(env.HOME ?? homedir(), '.claude', 'sessions')
}

function defaultDependencies(env: Record<string, string | undefined>): ClaudeRelayDependencies {
  return {
    sessionsDirectory: claudeSessionsDirectory(env),
    replyDirectory: join(concernStateDirectory('orchestrator', env), 'board-relay'),
    exists: existsSync,
    pidExists: pidAlive,
    statusTimeoutMs: 5_000,
  }
}

export function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

export function registryEntry(value: unknown): RegistryEntry | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Partial<Omit<RegistryEntry, 'status' | 'statusUpdatedAt'>> & {
    status?: unknown
    statusUpdatedAt?: unknown
  }
  return typeof row.sessionId === 'string' &&
    typeof row.messagingSocketPath === 'string' &&
    typeof row.pid === 'number' &&
    Number.isSafeInteger(row.pid) &&
    typeof row.procStart === 'string'
    ? ({
        ...row,
        status: REGISTRY_STATUSES.find((status) => status === row.status) ?? null,
        statusUpdatedAt:
          typeof row.statusUpdatedAt === 'number' && Number.isFinite(row.statusUpdatedAt)
            ? row.statusUpdatedAt
            : null,
      } as RegistryEntry)
    : null
}

function discoverSession(
  session: string,
  dependencies: ClaudeRelayDependencies,
): { entry: RegistryEntry; peerToken: string } | null {
  let names: string[]
  try {
    names = readdirSync(dependencies.sessionsDirectory)
  } catch {
    return null
  }
  for (const name of names.filter((candidate) => candidate.endsWith('.json')).sort()) {
    const entry = registryEntry(readJson(join(dependencies.sessionsDirectory, name)))
    if (
      !entry ||
      entry.sessionId !== session ||
      !dependencies.pidExists(entry.pid) ||
      !dependencies.exists(entry.messagingSocketPath)
    )
      continue
    const keyNames = names.filter(
      (candidate) => candidate.startsWith(`${entry.pid}.`) && candidate.endsWith('.key'),
    )
    for (const keyName of keyNames) {
      const key = readJson(join(dependencies.sessionsDirectory, keyName)) as {
        peerToken?: unknown
        procStart?: unknown
      } | null
      if (typeof key?.peerToken === 'string' && key.procStart === entry.procStart)
        return { entry, peerToken: key.peerToken }
    }
    return null
  }
  return null
}

async function deliverClaudeRelay(
  session: string,
  notice: string,
  dependencies: ClaudeRelayDependencies,
): Promise<BoardRelayDeliveryStatus> {
  const target = discoverSession(session, dependencies)
  if (!target) return 'socket-error'
  mkdirSync(dependencies.replyDirectory, { recursive: true, mode: 0o700 })
  const transportId = randomUUID()
  const replyPath = join(dependencies.replyDirectory, `${transportId}.sock`)
  return await new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout>
    const finish = (status: BoardRelayDeliveryStatus) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      server.close()
      try {
        unlinkSync(replyPath)
      } catch {}
      resolve(status)
    }
    const server = createServer((socket) => {
      let buffer = ''
      socket.setEncoding('utf8')
      socket.on('data', (chunk) => {
        buffer += chunk
        for (;;) {
          const newline = buffer.indexOf('\n')
          if (newline < 0) break
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          const frame = readControlFrame(line, transportId)
          if (frame) finish(frame)
        }
      })
    })
    server.on('error', () => finish('socket-error'))
    timer = setTimeout(() => finish('no-status'), dependencies.statusTimeoutMs)
    server.listen(replyPath, () => {
      const socket = createConnection(target.entry.messagingSocketPath)
      socket.on('error', () => finish('socket-error'))
      socket.on('connect', () => {
        const auth = { type: 'auth', token: target.peerToken }
        const frame = {
          msgV: 1,
          type: 'user',
          msg_id: transportId,
          from: `uds:${replyPath}`,
          message: { role: 'user', content: notice },
          priority: 'next',
        }
        socket.end(`${JSON.stringify(auth)}\n${JSON.stringify(frame)}\n`)
      })
    })
  })
}

function readControlFrame(line: string, transportId: string): BoardRelayDeliveryStatus | null {
  const value = (() => {
    try {
      return JSON.parse(line) as Record<string, unknown>
    } catch {
      return null
    }
  })()
  if (
    value?.type !== 'control' ||
    value.action !== 'peer_message_status' ||
    value.orig_msg_id !== transportId
  )
    return null
  return value.status === 'delivered' ||
    value.status === 'held' ||
    value.status === 'denied' ||
    value.status === 'expired'
    ? value.status
    : null
}

export function claudeSocketBoardRelay(
  input: {
    env?: Record<string, string | undefined>
    dependencies?: Partial<ClaudeRelayDependencies>
  } = {},
): BoardRelayDeliveryPort {
  const defaults = defaultDependencies(input.env ?? process.env)
  const dependencies = { ...defaults, ...input.dependencies }
  return {
    deliver: ({ session, notice }) => deliverClaudeRelay(session, notice, dependencies),
  }
}
