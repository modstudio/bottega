import { expect, test } from 'bun:test'
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONFIG_HOME_ENV } from '../../../shared/config-directory.ts'
import { readMachineFileValue, readMachineValue } from '../../../shared/machine-config.ts'
import { concernStateDirectory, STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import { machineSleepEvaluation } from './machine-sleep-command.ts'
import type { MachineSleepFact } from './machine-sleep-decision.ts'
import { recordMachineSleepFailure } from './machine-sleep-failures.ts'
import { machineSleepIfIdle } from './machine-sleep-run.ts'

const facts: MachineSleepFact[] = []

function streakFixture() {
  const root = mkdtempSync(join(tmpdir(), 'sleep-first-evaluation-'))
  const env = { [STATE_HOME_ENV]: root, [CONFIG_HOME_ENV]: root }
  const file = join(concernStateDirectory('orchestrator', env), 'machine-sleep-failures.json')
  return { env, file, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

const unexpectedSleep = async () => {
  throw new Error('unexpected sleep execution')
}

test('idle gate does not execute the destructive sequence for a keep verdict', async () => {
  const { env, file, cleanup } = streakFixture()
  try {
    recordMachineSleepFailure('previous failure', env)
    const oldFile = `${file}.original`
    linkSync(file, oldFile)
    const before = readFileSync(file, 'utf8')
    const result = await machineSleepIfIdle({
      evaluate: async () => ({
        facts,
        verdict: { verdict: 'keep', fact: 'live runs', reason: 'a run is live' },
      }),
      execute: unexpectedSleep,
      env,
    })
    expect(result.execution).toBeNull()
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect(statSync(file).ino).toBe(statSync(oldFile).ino)
  } finally {
    cleanup()
  }
})

test('idle gate executes the destructive sequence only for a sleep verdict', async () => {
  const { env, cleanup } = streakFixture()
  try {
    const result = await machineSleepIfIdle({
      evaluate: async () => ({
        facts,
        verdict: { verdict: 'sleep', reason: 'every fact is clear' },
      }),
      execute: async () => ({ status: 'deleted', snapshotId: 30 }),
      env,
    })
    expect(result.execution).toEqual({ status: 'deleted', snapshotId: 30 })
  } finally {
    cleanup()
  }
})

test.each(['throw', 'report'] as const)(
  'a first evaluation that returns %s advances the streak',
  async (outcome) => {
    const { env, file, cleanup } = streakFixture()
    const error = new Error('cannot read idle facts')
    try {
      recordMachineSleepFailure('previous failure', env)
      const result = machineSleepIfIdle({
        evaluate: async () => {
          if (outcome === 'throw') throw error
          return { facts, verdict: { verdict: 'report', fact: 'live runs', reason: error.message } }
        },
        execute: unexpectedSleep,
        env,
      })
      if (outcome === 'throw') await expect(result).rejects.toBe(error)
      else expect((await result).execution).toBeNull()
      expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
        count: 2,
        error: error.message,
      })
    } finally {
      cleanup()
    }
  },
)

test('an unset provider refuses the first evaluation without creating a streak', async () => {
  const { env, file, cleanup } = streakFixture()
  try {
    await expect(
      machineSleepIfIdle({
        evaluate: () =>
          machineSleepEvaluation({
            readFileValue: (key) => readMachineFileValue(key, env),
            readValue: readMachineValue,
            gatherFacts: async () => facts,
            readLastBusy: () => null,
            writeLastBusy: () => false,
            now: Date.now,
          }),
        execute: unexpectedSleep,
        env,
      }),
    ).rejects.toThrow('machine.sleep.provider is not set')
    expect(existsSync(file)).toBe(false)
  } finally {
    cleanup()
  }
})
