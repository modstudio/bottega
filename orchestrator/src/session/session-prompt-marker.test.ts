import { expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { newRecordId } from '../../../shared/record-id.ts'
import { concernStateDirectory } from '../../../shared/state-directory.ts'
import { clearSessionPrompt, SESSION_PROMPT_MARKER } from './session-prompt-marker.ts'

test('an undeletable marker gives one warning and removal returns normally', () => {
  const session = newRecordId()
  const file = join(
    concernStateDirectory('orchestrator', process.env),
    'session-prompt',
    createHash('sha256').update(session).digest('hex'),
  )
  mkdirSync(file, { recursive: true })
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    expect(() => clearSessionPrompt(session)).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)
  } finally {
    warn.mockRestore()
    rmSync(file, { recursive: true, force: true })
  }
})

test('the hook and CLI use the same marker path, hash and lifetime', async () => {
  const hook = await Bun.file(join(import.meta.dir, '../../hooks/session-prompt.py')).text()
  const path = hook.match(/^MARKER_PATH = \((.*)\)$/m)?.[1]
  expect(JSON.parse(`[${path}]`)).toEqual([...SESSION_PROMPT_MARKER.path])
  expect(hook.match(/^MARKER_HASH = "(.*)"$/m)?.[1]).toBe(SESSION_PROMPT_MARKER.hash)
  expect(Number(hook.match(/^MARKER_LIFETIME_SECONDS = (\d+)$/m)?.[1])).toBe(
    SESSION_PROMPT_MARKER.lifetimeSeconds,
  )
})
