import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migratedTestDatabase } from '../database/test-database.fixture.ts'
import {
  gatherMachineSleepFacts,
  readMachineSleepLastBusy,
  writeMachineSleepLastBusy,
} from './machine-sleep-adapters.ts'
import { MACHINE_SLEEP_FACT_NAMES } from './machine-sleep-decision.ts'

test('gathers every machine-sleep fact in decision order', async () => {
  const database = migratedTestDatabase()
  try {
    const facts = await gatherMachineSleepFacts(database, Date.now(), 30)
    expect(facts.map((fact) => fact.name)).toEqual([...MACHINE_SLEEP_FACT_NAMES])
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
