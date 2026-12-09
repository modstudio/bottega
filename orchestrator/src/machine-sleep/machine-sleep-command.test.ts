import { expect, test } from 'bun:test'
import type { MachineConfigKey } from '../../../shared/machine-config.ts'
import {
  type MachineSleepCommandDependencies,
  machineSleepDryRun,
} from './machine-sleep-command.ts'
import { MACHINE_SLEEP_FACT_NAMES, type MachineSleepFact } from './machine-sleep-decision.ts'

const NOW = Date.parse('2026-12-09T12:00:00.000Z')
const clearFacts = (): MachineSleepFact[] =>
  MACHINE_SLEEP_FACT_NAMES.map((name) => ({ name, state: 'clear' }))

function dependencies(
  overrides: Partial<MachineSleepCommandDependencies> = {},
): MachineSleepCommandDependencies {
  return {
    readFileValue: () => 'hetzner',
    readValue: ((key: MachineConfigKey) =>
      key === 'machine.sleep.idle_minutes'
        ? 30
        : '') as MachineSleepCommandDependencies['readValue'],
    gatherFacts: async () => clearFacts(),
    readLastBusy: () => NOW - 30 * 60_000,
    writeLastBusy: () => true,
    now: () => NOW,
    ...overrides,
  }
}

test('dry run refuses before gathering facts when the provider key is absent', async () => {
  let gathered = false
  await expect(
    machineSleepDryRun(
      dependencies({
        readFileValue: () => undefined,
        gatherFacts: async () => {
          gathered = true
          return clearFacts()
        },
      }),
    ),
  ).rejects.toThrow('machine.sleep.provider is not set')
  expect(gathered).toBe(false)
})

test('first clear dry run starts the idle window without taking provider action', async () => {
  const written: number[] = []
  const verdict = await machineSleepDryRun(
    dependencies({
      readLastBusy: () => null,
      writeLastBusy: (atMs) => {
        written.push(atMs)
        return true
      },
    }),
  )
  expect(verdict).toMatchObject({ verdict: 'keep', fact: 'idle window' })
  expect(written).toEqual([NOW])
})

test('active facts refresh the last-busy stamp', async () => {
  const written: number[] = []
  const facts = clearFacts()
  facts[0] = { name: 'live runs', state: 'active' }
  const verdict = await machineSleepDryRun(
    dependencies({
      gatherFacts: async () => facts,
      writeLastBusy: (atMs) => {
        written.push(atMs)
        return true
      },
    }),
  )
  expect(verdict).toMatchObject({ verdict: 'keep', fact: 'live runs' })
  expect(written).toEqual([NOW])
})

test('clear facts and an expired readable stamp reach sleep without rewriting the stamp', async () => {
  const written: number[] = []
  const verdict = await machineSleepDryRun(
    dependencies({
      readLastBusy: () => NOW - 31 * 60_000,
      writeLastBusy: (atMs) => {
        written.push(atMs)
        return true
      },
    }),
  )
  expect(verdict).toMatchObject({ verdict: 'sleep' })
  expect(written).toEqual([])
})
