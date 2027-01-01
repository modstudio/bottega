// concern: machine-local prompt flow marker
import { createHash } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { concernStateDirectory } from '../../../shared/state-directory.ts'

export const SESSION_PROMPT_MARKER = {
  // Mirrors MARKER_PATH in orchestrator/hooks/session-prompt.py.
  path: ['orchestrator', 'session-prompt'],
  // Mirrors MARKER_HASH in orchestrator/hooks/session-prompt.py.
  hash: 'sha256',
  // Mirrors MARKER_LIFETIME_SECONDS in orchestrator/hooks/session-prompt.py.
  lifetimeSeconds: 3600,
} as const

const markerDirectory = () =>
  join(
    concernStateDirectory(SESSION_PROMPT_MARKER.path[0], process.env),
    SESSION_PROMPT_MARKER.path[1],
  )
export function sessionPromptMarkerPath(session: string) {
  const name = createHash(SESSION_PROMPT_MARKER.hash).update(session).digest('hex')
  return join(markerDirectory(), name)
}

export function markSessionPrompt(session: string) {
  mkdirSync(markerDirectory(), { recursive: true, mode: 0o700 })
  writeFileSync(sessionPromptMarkerPath(session), '', { mode: 0o600 })
}

export function clearSessionPrompt(session: string | null | undefined) {
  if (!session) return
  try {
    rmSync(sessionPromptMarkerPath(session), { force: true })
  } catch (error) {
    console.warn(`Could not remove the prompt marker for session ${session}: ${String(error)}`)
  }
}
