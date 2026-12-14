// concern: machine sleep fact adapters
/** Gathers machine-local idle facts and owns the durable last-busy observation. */

import type { Database } from 'bun:sqlite'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { concernStateDirectory } from '../../../shared/state-directory.ts'
import { db } from '../database/db.ts'
import { capacityWaitSinceForRun } from '../events.ts'
import { liveRunIds } from '../run/run-liveness.ts'
import type { MachineSleepFact, MachineSleepFactName } from './machine-sleep-decision.ts'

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
  const live = liveRunIds(database, nowMs)
  return database
    .query<{ record_id: string }, []>("SELECT record_id FROM run WHERE status='running'")
    .all()
    .flatMap((run) => (live.has(run.record_id) ? [run.record_id] : []))
}

function hasCapacityWait(database: Database): string[] {
  const runs = database
    .query("SELECT record_id FROM run WHERE status IN ('running','asking')")
    .all() as { record_id: string }[]
  return runs.flatMap((run) =>
    capacityWaitSinceForRun(run.record_id) !== null ? [run.record_id] : [],
  )
}

function hasArchitectPresence(database: Database, nowMs: number, idleMinutes: number): string[] {
  const cutoff = new Date(nowMs - idleMinutes * 60_000).toISOString()
  return database
    .query<{ session_id: string }, [string, string]>(
      "SELECT session_id FROM presence WHERE role='architect' AND machine=? AND last_seen>=?",
    )
    .all(hostname(), cutoff)
    .map((row) => row.session_id)
}

export async function gatherMachineSleepFacts(
  database: Database | undefined,
  nowMs: number,
  idleMinutes: number,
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
      () => hasArchitectPresence(database, nowMs, idleMinutes),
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
