// concern: session heartbeat start marker
/** Records the recent heartbeat start that bridges an idle heartbeat's exit to its first dispatch. */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { concernStateDirectory, type StateEnvironment } from '../../../shared/state-directory.ts'

type HeartbeatStartMarker = {
  sessionId: string
  startedAt: string
}

const MARKER_DIRECTORY = 'heartbeat-start-markers'

function markerDirectory(env: StateEnvironment): string {
  return join(concernStateDirectory('orchestrator', env), MARKER_DIRECTORY)
}

function markerPath(sessionId: string, env: StateEnvironment): string {
  return join(markerDirectory(env), `${Buffer.from(sessionId).toString('base64url')}.json`)
}

function parseMarker(raw: string, sessionId: string): HeartbeatStartMarker | null {
  try {
    const value = JSON.parse(raw) as Partial<HeartbeatStartMarker>
    if (value.sessionId !== sessionId || typeof value.startedAt !== 'string') return null
    if (!Number.isFinite(Date.parse(value.startedAt))) return null
    return { sessionId: value.sessionId, startedAt: value.startedAt }
  } catch {
    return null
  }
}

export function writeHeartbeatStartMarker(
  sessionId: string,
  env: StateEnvironment = process.env,
  startedAt = new Date(),
): HeartbeatStartMarker {
  const directory = markerDirectory(env)
  const path = markerPath(sessionId, env)
  const marker = { sessionId, startedAt: startedAt.toISOString() }
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const temporary = `${path}.${randomUUID()}.tmp`
    writeFileSync(temporary, `${JSON.stringify(marker)}\n`, { mode: 0o600, flag: 'wx' })
    renameSync(temporary, path)
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error)
    throw new Error(
      renderRefusal(
        refusal(
          'session.heartbeat-marker-unwritable',
          `heartbeat start marker could not be written: ${path}: ${cause}`,
          { kind: 'edit', text: `make the state directory writable: ${dirname(path)}` },
        ),
      ),
      { cause: error },
    )
  }
  return marker
}

export function readHeartbeatStartMarkerAgeMs(
  sessionId: string,
  env: StateEnvironment = process.env,
  nowMs = Date.now(),
): number | null {
  try {
    const marker = parseMarker(readFileSync(markerPath(sessionId, env), 'utf8'), sessionId)
    return marker ? nowMs - Date.parse(marker.startedAt) : null
  } catch {
    return null
  }
}

export function consumeHeartbeatStartMarker(
  sessionId: string,
  env: StateEnvironment = process.env,
): void {
  try {
    unlinkSync(markerPath(sessionId, env))
  } catch {}
}
