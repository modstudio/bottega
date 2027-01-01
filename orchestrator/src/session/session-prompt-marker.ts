// concern: machine-local prompt flow marker
import { createHash } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { concernStateDirectory } from '../../../shared/state-directory.ts'

function markerPath(session: string) {
  const directory = join(concernStateDirectory('orchestrator', process.env), 'session-prompt')
  const name = createHash('sha256').update(session).digest('hex')
  return { directory, file: join(directory, name) }
}

export function markSessionPrompt(session: string) {
  const { directory, file } = markerPath(session)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  writeFileSync(file, '', { mode: 0o600 })
}

export function clearSessionPrompt(session: string | null | undefined) {
  if (session) rmSync(markerPath(session).file, { force: true })
}
