import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  consumeHeartbeatStartMarker,
  readHeartbeatStartMarkerAgeMs,
  writeHeartbeatStartMarker,
} from './heartbeat-start-marker.ts'

test('heartbeat start markers are written, read, and consumed in the per-user state directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'heartbeat-start-marker-'))
  const env = { BOTTEGA_STATE_HOME: root }
  const startedAt = new Date('2026-12-11T12:00:00.000Z')
  try {
    writeHeartbeatStartMarker('session-a', env, startedAt)
    expect(readHeartbeatStartMarkerAgeMs('session-a', env, startedAt.getTime() + 2_000)).toBe(2_000)
    expect(readHeartbeatStartMarkerAgeMs('session-other', env, startedAt.getTime())).toBeNull()

    consumeHeartbeatStartMarker('session-a', env)
    expect(readHeartbeatStartMarkerAgeMs('session-a', env, startedAt.getTime())).toBeNull()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('heartbeat marker consumption ignores filesystem failures after dispatch admission', () => {
  const root = mkdtempSync(join(tmpdir(), 'heartbeat-start-marker-consume-'))
  const stateHome = join(root, 'state')
  try {
    writeFileSync(stateHome, 'not a directory')
    expect(() =>
      consumeHeartbeatStartMarker('session-a', { BOTTEGA_STATE_HOME: stateHome }),
    ).not.toThrow()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
