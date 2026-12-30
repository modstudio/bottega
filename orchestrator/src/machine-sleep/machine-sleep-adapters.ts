// concern: machine sleep fact adapters
/** Gathers machine-local idle facts and owns the durable last-busy observation. */

import type { Database } from 'bun:sqlite'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { concernStateDirectory } from '../../../shared/state-directory.ts'
import { assertRegistryReadable, readRegistry } from '../board/board-presence-sync.ts'
import { claudeSessionsDirectory, registryEntry } from '../board/board-relay-claude-socket.ts'
import { db } from '../database/db.ts'
import { capacityWaitSinceForRun } from '../events.ts'
import { runningLiveRunIds } from '../run/run-liveness.ts'
import {
  type MachineSleepFact,
  type MachineSleepFactName,
  type SleepRegistryEntry,
  sessionsKeepingAwake,
} from './machine-sleep-decision.ts'

const LAST_BUSY_FILE = 'machine-sleep-last-busy.json'

const errorDetail = (error: unknown) => (error instanceof Error ? error.message : String(error))

async function observedFact(
  name: MachineSleepFactName,
  observe: () => string[] | Promise<string[]>,
  activeDetail: string,
): Promise<MachineSleepFact> {
  try {
    const ids = await observe()
    return ids.length > 0
      ? { name, state: 'active', detail: activeDetail, ids }
      : { name, state: 'clear' }
  } catch (error) {
    return { name, state: 'unreadable', detail: `${name} could not be read: ${errorDetail(error)}` }
  }
}

function hasLiveRun(database: Database, nowMs: number): string[] {
  return [...runningLiveRunIds(database, nowMs)]
}

export function hasMachineSleepRunSince(boundaryMs: number, database: Database = db()): boolean {
  // The local run row is stamped at insertion, before the agent starts.
  try {
    return (
      database
        .query('SELECT 1 FROM run WHERE started_at >= ? LIMIT 1')
        .get(new Date(boundaryMs).toISOString()) !== null
    )
  } catch (error) {
    throw new Error(`runs since the sleep boundary could not be read: ${errorDetail(error)}`)
  }
}

function hasCapacityWait(database: Database): string[] {
  const runs = database
    .query("SELECT record_id FROM run WHERE status IN ('running','asking')")
    .all() as { record_id: string }[]
  return runs.flatMap((run) =>
    capacityWaitSinceForRun(run.record_id) !== null ? [run.record_id] : [],
  )
}

/** Throws when the registry directory exists but cannot be read, so the fact reads as unreadable. */
function sleepRegistry(sessionsDirectory: string): SleepRegistryEntry[] {
  assertRegistryReadable(sessionsDirectory)
  return readRegistry(sessionsDirectory).flatMap((value) => {
    const entry = registryEntry(value)
    if (!entry) return []
    const { sessionId, status, statusUpdatedAt } = entry
    return [{ sessionId, status, statusUpdatedAt }]
  })
}

function hasArchitectPresence(
  database: Database,
  nowMs: number,
  idleMinutes: number,
  sessionsDirectory: string,
): string[] {
  const cutoff = new Date(nowMs - idleMinutes * 60_000).toISOString()
  const presenceIds = database
    .query<{ session_id: string }, [string, string]>(
      "SELECT session_id FROM presence WHERE role='architect' AND machine=? AND last_seen>=?",
    )
    .all(hostname(), cutoff)
    .map((row) => row.session_id)
  return sessionsKeepingAwake({
    presenceIds,
    registry: sleepRegistry(sessionsDirectory),
    nowMs,
    idleMinutes,
  })
}

export async function gatherMachineSleepFacts(
  database: Database | undefined,
  nowMs: number,
  idleMinutes: number,
  sessionsDirectory: string = claudeSessionsDirectory(process.env),
): Promise<MachineSleepFact[]> {
  database ??= db()
  return Promise.all([
    observedFact('live runs', () => hasLiveRun(database, nowMs), 'a run is running'),
    observedFact(
      'capacity waits',
      () => hasCapacityWait(database),
      'a run is waiting for capacity',
    ),
    observedFact(
      'architect presence',
      () => hasArchitectPresence(database, nowMs, idleMinutes, sessionsDirectory),
      `an architect was present on this machine within ${idleMinutes} minutes`,
    ),
  ])
}

function machineSleepLastBusyPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(concernStateDirectory('orchestrator', env), LAST_BUSY_FILE)
}

export function readMachineSleepLastBusy(
  env: NodeJS.ProcessEnv = process.env,
): number | null | 'unreadable' {
  const path = machineSleepLastBusyPath(env)
  if (!existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { last_busy_at?: unknown }
    if (typeof parsed.last_busy_at !== 'string') return 'unreadable'
    const timestamp = Date.parse(parsed.last_busy_at)
    return Number.isFinite(timestamp) ? timestamp : 'unreadable'
  } catch {
    return 'unreadable'
  }
}

export function writeMachineSleepLastBusy(
  atMs: number,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const path = machineSleepLastBusyPath(env)
  const directory = concernStateDirectory('orchestrator', env)
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    writeFileSync(
      temporary,
      `${JSON.stringify({ last_busy_at: new Date(atMs).toISOString() })}\n`,
      {
        mode: 0o600,
      },
    )
    renameSync(temporary, path)
    chmodSync(path, 0o600)
    return true
  } catch {
    return false
  }
}
