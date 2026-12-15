import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { MachineConfigKey } from '../../../shared/machine-config.ts'
import {
  formatMachineSleepReport,
  type MachineSleepCommandDependencies,
  machineSleepEvaluation,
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
        : key === 'machine.sleep.keep_snapshots'
          ? 2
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
    machineSleepEvaluation(
      dependencies({
        readFileValue: () => undefined,
        gatherFacts: async () => {
          gathered = true
          return clearFacts()
        },
      }),
    ),
  ).rejects.toThrow(
    `refusal: machine-sleep.provider-unset\ncleared by: ${PLATFORM_SLUG} config set --machine machine.sleep.provider hetzner`,
  )
  expect(gathered).toBe(false)
})

test('dry run reports invalid snapshot retention before gathering facts', async () => {
  let gathered = false
  await expect(
    machineSleepEvaluation(
      dependencies({
        readValue: ((key: MachineConfigKey) =>
          key === 'machine.sleep.keep_snapshots'
            ? 1.5
            : 30) as MachineSleepCommandDependencies['readValue'],
        gatherFacts: async () => {
          gathered = true
          return clearFacts()
        },
      }),
    ),
  ).rejects.toThrow(`${PLATFORM_SLUG} config set --machine machine.sleep.keep_snapshots 2`)
  expect(gathered).toBe(false)
})

test('first clear dry run starts the idle window without taking provider action', async () => {
  const written: number[] = []
  const { verdict } = await machineSleepEvaluation(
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
  const { verdict } = await machineSleepEvaluation(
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
  const { verdict } = await machineSleepEvaluation(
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

test('verdict report prints every fact and the ids that decide a keep', () => {
  const facts = clearFacts()
  facts[0] = { name: 'live runs', state: 'active', detail: 'a run is active', ids: ['run-12'] }
  const output = formatMachineSleepReport(facts, {
    verdict: 'keep',
    fact: 'live runs',
    reason: 'a run is active',
  })
  expect(output).toContain('deciding ids: run-12')
})
