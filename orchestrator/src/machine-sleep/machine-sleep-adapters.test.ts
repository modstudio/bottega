import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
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

    const facts = await gatherMachineSleepFacts(database, now, 30)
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
    const clearedFacts = await gatherMachineSleepFacts(database, now, 30)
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
