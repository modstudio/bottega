// concern: machine sleep fact adapters
/** Gathers machine-local idle facts and owns the durable last-busy observation. */

import type { Database } from 'bun:sqlite'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { pidAlive } from '../../../shared/process-identity.ts'
import { concernStateDirectory } from '../../../shared/state-directory.ts'
import { db } from '../database/db.ts'
import { capacityWaitSinceForRun } from '../events.ts'
import { inboxQuestionGroups, waitingQuestions } from '../question-store/question-store-read.ts'
import { recordedRunLivenessFacts, runAlive } from '../run/run-alive.ts'
import { runLeaseState } from '../run/run-lease.ts'
import { recordedOwnerProcess } from '../run/run-owner-session-liveness.ts'
import type { MachineSleepFact, MachineSleepFactName } from './machine-sleep-decision.ts'

const LAST_BUSY_FILE = 'machine-sleep-last-busy.json'

const errorDetail = (error: unknown) => (error instanceof Error ? error.message : String(error))

async function observedFact(
  name: MachineSleepFactName,
  observe: () => boolean | Promise<boolean>,
  activeDetail: string,
): Promise<MachineSleepFact> {
  try {
    return (await observe())
      ? { name, state: 'active', detail: activeDetail }
      : { name, state: 'clear' }
  } catch (error) {
    return { name, state: 'unreadable', detail: `${name} could not be read: ${errorDetail(error)}` }
  }
}

type LiveRunRow = {
  record_id: string
  status: string
  pid: number | null
  executor: 'external' | 'harness'
  session_id: string | null
  started_at: string
  session_last_seen: string | null
  harness_wall_bound_ms: number | null
}

function hasLiveRun(database: Database, nowMs: number): boolean {
  const rows = database
    .query(
      `SELECT record_id,status,pid,executor,session_id,started_at,harness_wall_bound_ms,
              (SELECT last_seen FROM session_seen WHERE session_id=run.session_id) session_last_seen
         FROM run WHERE status IN ('running','asking')`,
    )
    .all() as LiveRunRow[]
  return rows.some((row) =>
    runAlive({
      status: row.status,
      lease: runLeaseState(row.record_id),
      pidAlive: pidAlive(row.pid),
      ...recordedRunLivenessFacts(
        row,
        nowMs,
        60 * 60_000,
        recordedOwnerProcess(database, row.session_id, nowMs),
      ),
    }),
  )
}

async function hasOpenOrWaitingQuestion(database: Database): Promise<boolean> {
  const [waiting, inbox] = await Promise.all([
    waitingQuestions(database),
    inboxQuestionGroups(database),
  ])
  return waiting.length > 0 || inbox.run.length > 0
}

function hasCapacityWait(database: Database): boolean {
  const runs = database
    .query("SELECT record_id FROM run WHERE status IN ('running','asking')")
    .all() as { record_id: string }[]
  return runs.some((run) => capacityWaitSinceForRun(run.record_id) !== null)
}

function hasTerminalSession(): boolean {
  const loginctl = Bun.which('loginctl')
  if (!loginctl) throw new Error('loginctl is not installed')
  const listed = startBoundedSync([loginctl, 'list-sessions', '--no-legend', '--no-pager'], {
    budget: 'process-table',
  })
  if (listed.exitCode !== 0)
    throw new Error(
      'loginctl list-sessions failed; inspect it with `loginctl list-sessions --no-legend --no-pager`',
    )
  const sessionIds = listed.stdout
    .split('\n')
    .map((line) => line.trim().split(/\s+/, 1)[0])
    .filter((id): id is string => Boolean(id))
  for (const id of sessionIds) {
    const shown = startBoundedSync([loginctl, 'show-session', id, '-p', 'Type', '-p', 'Remote'], {
      budget: 'process-table',
    })
    if (shown.exitCode !== 0)
      throw new Error(
        `loginctl show-session ${id} failed; inspect it with \`loginctl show-session ${id} -p Type -p Remote\``,
      )
    const values = new Map(
      shown.stdout
        .trim()
        .split('\n')
        .map((line) => line.split('=', 2) as [string, string]),
    )
    if (values.get('Type') === 'tty' || values.get('Remote') === 'yes') return true
  }
  return false
}

function hasArchitectPresence(database: Database, nowMs: number, idleMinutes: number): boolean {
  const cutoff = new Date(nowMs - idleMinutes * 60_000).toISOString()
  return Boolean(
    database
      .query("SELECT 1 FROM presence WHERE role='architect' AND machine=? AND last_seen>=? LIMIT 1")
      .get(hostname(), cutoff),
  )
}

export async function gatherMachineSleepFacts(
  database: Database = db(),
  nowMs = Date.now(),
  idleMinutes = 30,
): Promise<MachineSleepFact[]> {
  return Promise.all([
    observedFact('live runs', () => hasLiveRun(database, nowMs), 'a run is running or asking'),
    observedFact(
      'open questions',
      () => hasOpenOrWaitingQuestion(database),
      'a question is waiting or open',
    ),
    observedFact(
      'capacity waits',
      () => hasCapacityWait(database),
      'a run is waiting for capacity',
    ),
    observedFact(
      'terminal sessions',
      hasTerminalSession,
      'a logind tty or remote session is logged in',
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
