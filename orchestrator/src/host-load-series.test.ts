import { beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { boundedJsonLinePath } from '../../shared/bounded-json-lines-log.ts'
import { STATE_HOME_ENV } from '../../shared/state-directory.ts'
import { dir as suiteDir } from '../test/fixtures/store.ts'
import { trackedTestResidue } from '../test/residue.ts'
import { type HostLoad, measureHostLoad } from './gate-load.ts'
import {
  HOST_LOAD_LOG_NAME,
  HOST_LOAD_WAIT_MIN_MS,
  type HostLoadSeriesSample,
  readHostLoadSeriesSince,
  recordHostLoadSeriesSample,
  summarizeHostLoadWindow,
} from './host-load-series.ts'

const trackResidue = trackedTestResidue()
let state: string
let env: NodeJS.ProcessEnv

beforeEach(() => {
  state = trackResidue(join(suiteDir, `host-load-${crypto.randomUUID()}`))
  env = { ...process.env, [STATE_HOME_ENV]: state }
})

const sample = (over: Partial<HostLoadSeriesSample> = {}): HostLoadSeriesSample => ({
  at: '2026-10-30T17:00:00.000Z',
  cpuBusy: 2,
  swapUsed: 1_000,
  loadavg1: 1.5,
  ...over,
})

const load = (cpuBusy: number | null): HostLoad => ({
  gates: 0,
  loadavg: 1.5,
  cpuBusy,
  ncpu: 4,
  freeMem: 1_000,
  pressure: 'normal',
  swapUsed: 2_000,
  swapTotal: 4_000,
  swapGrowthBytesPerSec: null,
  recentAdmissions: 0,
  waitingRequests: 0,
  oldestWaitMs: 0,
})

const cpu = (user: number, idle: number) => ({
  model: 'fixed',
  speed: 1,
  times: { user, nice: 0, sys: 0, idle, irq: 0 },
})

describe('host load sampler', () => {
  test('a clock that moves back starts a new reading', () => {
    const measure = (now: number, user: number, idle: number) =>
      measureHostLoad(env, process.pid, 'win32', now, { readCpus: () => [cpu(user, idle)] }).cpuBusy
    measure(Date.now() + 60_000, 0, 0)
    measure(1_000, 0, 0)
    expect(measure(2_000, 50, 50)).toBe(0.5)
  })

  test('two readings append one complete line that round-trips', async () => {
    const readings = [
      [cpu(0, 0), cpu(0, 0)],
      [cpu(100, 0), cpu(50, 50)],
    ]
    let now = 0
    const result = await recordHostLoadSeriesSample({
      env,
      measure: () => {
        now += 1_000
        return {
          ...measureHostLoad(env, process.pid, 'win32', now, {
            readCpus: () => readings.shift()!,
          }),
          loadavg: 1.5,
          swapUsed: 2_000,
        }
      },
      sleep: async () => {},
      now: () => new Date('2026-10-30T17:00:01.000Z'),
    })

    expect(result).toEqual({
      at: '2026-10-30T17:00:01.000Z',
      cpuBusy: 1.5,
      swapUsed: 2_000,
      loadavg1: 1.5,
    })
    expect(readHostLoadSeriesSince('2026-10-30T17:00:00.000Z', env)).toEqual([result])
    expect(readFileSync(boundedJsonLinePath(HOST_LOAD_LOG_NAME, env), 'utf8')).toBe(
      `${JSON.stringify(result)}\n`,
    )
  })

  test('refuses a second reading without a CPU delta', async () => {
    await expect(
      recordHostLoadSeriesSample({ env, measure: () => load(null), sleep: async () => {} }),
    ).rejects.toThrow('produced no delta')
  })

  test('refuses when the state root cannot be a directory', async () => {
    writeFileSync(state, 'not a directory')
    await expect(
      recordHostLoadSeriesSample({
        env,
        measure: () => load(1),
        sleep: async () => {},
      }),
    ).rejects.toThrow(`make the state directory writable: ${join(state, 'orchestrator')}`)
  })
})

describe('host load window', () => {
  test('returns nearest-rank quantiles, swap delta, and qualifying wait count', () => {
    const samples = [
      sample({ cpuBusy: 1 }),
      sample({ at: '2026-10-30T17:01:00.000Z', cpuBusy: 4, swapUsed: 1_500 }),
      sample({ at: '2026-10-30T17:02:00.000Z', cpuBusy: 2, swapUsed: 2_000, loadavg1: 3 }),
    ]
    const waits = [
      {
        at: samples[0]!.at,
        resourceKind: 'cpu' as const,
        resourceKey: 'host-capacity',
        durationMs: HOST_LOAD_WAIT_MIN_MS,
        occurrences: 3,
      },
      {
        at: samples[0]!.at,
        resourceKind: 'cpu' as const,
        resourceKey: 'host-capacity',
        durationMs: HOST_LOAD_WAIT_MIN_MS - 1,
        occurrences: 1,
      },
      {
        at: samples[0]!.at,
        resourceKind: 'lock' as const,
        resourceKey: 'create',
        durationMs: 5_000,
        occurrences: 1,
      },
    ]

    expect(summarizeHostLoadWindow(samples, [0.5, 0.95], waits)).toEqual({
      sampleCount: 3,
      firstSampleAt: '2026-10-30T17:00:00.000Z',
      lastSampleAt: '2026-10-30T17:02:00.000Z',
      cpuBusyQuantiles: { '0.5': 2, '0.95': 4 },
      latestSwapUsed: 2_000,
      swapDelta: 1_000,
      latestLoadavg1: 3,
      hostCapacityWaitCount: 3,
    })
  })

  test('an empty sample window is never a zero report', () => {
    expect(summarizeHostLoadWindow([], [0.5], [])).toBeNull()
  })
})
