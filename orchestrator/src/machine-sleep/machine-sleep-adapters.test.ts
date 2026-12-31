import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { newRecordId } from '../../../shared/record-id.ts'
import { db } from '../database/db.ts'
import { migratedTestDatabase } from '../database/test-database.fixture.ts'
import {
  gatherMachineSleepFacts,
  readMachineSleepLastBusy,
  writeMachineSleepLastBusy,
} from './machine-sleep-adapters.ts'
import { MACHINE_SLEEP_FACT_NAMES } from './machine-sleep-decision.ts'

test('gathers every machine-sleep fact and reads recent architect presence', async () => {
  const database = migratedTestDatabase()
  try {
    const now = Date.parse('2026-12-11T12:00:00.000Z')
    database
      .query(
        `INSERT INTO presence (session_id,harness,role,machine,project,cwd,last_seen)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run(
        'fresh-local-architect',
        'claude',
        'architect',
        hostname(),
        'project',
        '/tmp/project',
        new Date(now - 29 * 60_000).toISOString(),
      )
    database
      .query(
        `INSERT INTO presence (session_id,harness,role,machine,project,cwd,last_seen)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run(
        'old-local-architect',
        'claude',
        'architect',
        hostname(),
        'project',
        '/tmp/project',
        new Date(now - 31 * 60_000).toISOString(),
      )
    database
      .query(
        `INSERT INTO presence (session_id,harness,role,machine,project,cwd,last_seen)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run(
        'fresh-other-machine-architect',
        'claude',
        'architect',
        `${hostname()}-other`,
        'project',
        '/tmp/project',
        new Date(now - 1_000).toISOString(),
      )

    const noRegistry = join(tmpdir(), 'machine-sleep-no-registry')
    const facts = await gatherMachineSleepFacts(database, now, 30, noRegistry)
    expect(facts.map((fact) => fact.name)).toEqual([...MACHINE_SLEEP_FACT_NAMES])
    expect(facts.some((fact) => fact.state === 'unreadable')).toBe(false)
    expect(facts.find((fact) => fact.name === 'architect presence')).toEqual({
      name: 'architect presence',
      state: 'active',
      detail: 'an architect was present on this machine within 30 minutes',
      ids: ['fresh-local-architect'],
    })

    database
      .query('UPDATE presence SET last_seen=? WHERE session_id=?')
      .run(new Date(now - 31 * 60_000).toISOString(), 'fresh-local-architect')
    const clearedFacts = await gatherMachineSleepFacts(database, now, 30, noRegistry)
    expect(clearedFacts.some((fact) => fact.state === 'unreadable')).toBe(false)
    expect(clearedFacts.find((fact) => fact.name === 'architect presence')).toEqual({
      name: 'architect presence',
      state: 'clear',
    })
  } finally {
    database.close()
  }
})

test('the durable last-busy observation round trips through the configured state root', () => {
  const root = mkdtempSync(join(tmpdir(), 'machine-sleep-last-busy-'))
  const env = { BOTTEGA_STATE_HOME: root }
  try {
    expect(readMachineSleepLastBusy(env)).toBeNull()
    expect(writeMachineSleepLastBusy(1_797_163_200_000, env)).toBe(true)
    expect(readMachineSleepLastBusy(env)).toBe(1_797_163_200_000)
  } finally {
    rmSync(root, { recursive: true })
  }
})

test('only a running run makes the live-run sleep fact busy', async () => {
  const database = db()
  const insert = database.query(
    `INSERT INTO run
      (record_id,number,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status,pid,probe)
     VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM run),?,'codex','implement','x',1,'x',?,?,1)`,
  )
  const asking = newRecordId()
  const running = newRecordId()
  try {
    insert.run(asking, new Date().toISOString(), 'asking', process.pid)
    let facts = await gatherMachineSleepFacts(database, Date.now(), 30)
    expect(facts.find((fact) => fact.name === 'live runs')).toEqual({
      name: 'live runs',
      state: 'clear',
    })

    insert.run(running, new Date().toISOString(), 'running', process.pid)
    facts = await gatherMachineSleepFacts(database, Date.now(), 30)
    expect(facts.find((fact) => fact.name === 'live runs')).toEqual({
      name: 'live runs',
      state: 'active',
      detail: 'a run is running',
      ids: [running],
    })
  } finally {
    database.query('DELETE FROM run WHERE record_id IN (?,?)').run(asking, running)
  }
})

test('only a busy or recently active architect holds the machine awake', async () => {
  const home = mkdtempSync(join(tmpdir(), 'machine-sleep-registry-'))
  const database = migratedTestDatabase()
  try {
    const now = Date.parse('2026-12-11T12:00:00.000Z')
    const insert = database.query(
      `INSERT INTO presence (session_id,harness,role,machine,project,cwd,last_seen)
       VALUES (?,?,?,?,?,?,?)`,
    )
    for (const id of [
      'idle-session',
      'busy-session',
      'fresh-idle-session',
      'old-waiting-session',
      'fresh-waiting-session',
      'shell-session',
    ])
      insert.run(
        id,
        'claude',
        'architect',
        hostname(),
        'project',
        '/tmp/p',
        new Date(now).toISOString(),
      )
    const sessions = join(home, '.claude', 'sessions')
    mkdirSync(sessions, { recursive: true })
    const entry = (sessionId: string, status: string, statusUpdatedAt: number) =>
      JSON.stringify({
        sessionId,
        messagingSocketPath: '/x',
        pid: 1,
        procStart: 'p',
        status,
        statusUpdatedAt,
      })
    writeFileSync(join(sessions, '1.json'), entry('idle-session', 'idle', now - 48 * 3_600_000))
    writeFileSync(join(sessions, '2.json'), entry('busy-session', 'busy', now - 48 * 3_600_000))
    writeFileSync(join(sessions, '3.json'), entry('fresh-idle-session', 'idle', now - 10 * 60_000))
    writeFileSync(
      join(sessions, '4.json'),
      entry('old-waiting-session', 'waiting', now - 7 * 3_600_000),
    )
    writeFileSync(
      join(sessions, '5.json'),
      entry('fresh-waiting-session', 'waiting', now - 10 * 60_000),
    )
    writeFileSync(join(sessions, '6.json'), entry('shell-session', 'shell', now - 7 * 3_600_000))
    const facts = await gatherMachineSleepFacts(database, now, 30, sessions)
    expect(facts.find((fact) => fact.name === 'architect presence')?.ids).toEqual([
      'busy-session',
      'fresh-idle-session',
      'fresh-waiting-session',
      'shell-session',
    ])
  } finally {
    database.close()
    rmSync(home, { recursive: true })
  }
})
