// concern: board-presence-sync
/** Turns the Claude session registry into board presence rows. Must not know the relay socket frame or the watch loop. */

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pidAlive } from '../../../shared/process-identity.ts'
import { claudeSessionsDirectory, readJson, registryEntry } from './board-relay-claude-socket.ts'
import { recordPresence } from './board-service.ts'

export type PresenceSession = { sessionId: string; cwd: string; startedAt: number }

export type PresenceFacts = {
  pidAlive: (pid: number) => boolean
  socketExists: (path: string) => boolean
}

/** Which registry entries are live interactive sessions with a usable start instant? */
export function livePresenceSessions(entries: unknown[], facts: PresenceFacts): PresenceSession[] {
  const sessions: PresenceSession[] = []
  for (const value of entries) {
    const entry = registryEntry(value)
    if (!entry) continue
    const row = value as { kind?: unknown; cwd?: unknown; startedAt?: unknown }
    if (
      row.kind !== 'interactive' ||
      typeof row.cwd !== 'string' ||
      row.cwd === '' ||
      typeof row.startedAt !== 'number' ||
      !Number.isFinite(row.startedAt) ||
      !facts.pidAlive(entry.pid) ||
      !facts.socketExists(entry.messagingSocketPath)
    )
      continue
    sessions.push({ sessionId: entry.sessionId, cwd: row.cwd, startedAt: row.startedAt })
  }
  return sessions
}

export type PresenceSyncInput = {
  sessionsDirectory?: string
  env?: Record<string, string | undefined>
  now?: () => number
  facts?: PresenceFacts
  record?: typeof recordPresence
}

/** A missing registry directory means no Claude is installed; any other read failure is an observation error. */
export function assertRegistryReadable(directory: string): void {
  try {
    readdirSync(directory)
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw cause
  }
}

export function readRegistry(directory: string): unknown[] {
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch {
    return []
  }
  return names
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => readJson(join(directory, name)))
}

/** Records one presence row per live interactive session; returns how many were recorded. */
export function syncBoardPresence(input: PresenceSyncInput = {}): number {
  const directory = input.sessionsDirectory ?? claudeSessionsDirectory(input.env ?? process.env)
  const facts = input.facts ?? { pidAlive, socketExists: existsSync }
  const record = input.record ?? recordPresence
  const at = new Date((input.now ?? Date.now)()).toISOString()
  let recorded = 0
  for (const session of livePresenceSessions(readRegistry(directory), facts)) {
    try {
      if (
        record(
          session.cwd,
          { CLAUDE_CODE_SESSION_ID: session.sessionId },
          at,
          new Date(session.startedAt).toISOString(),
        )
      )
        recorded += 1
    } catch {}
  }
  return recorded
}
