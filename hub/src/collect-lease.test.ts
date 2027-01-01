/**
 * The collect lease, on a database of its own.
 *
 * A separate file so the preloaded migrated store and the process-wide lease
 * handle are isolated from the larger behavioral fixture.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import {
  readCollectLeaseContentionSince,
  readCollectLeaseHoldsSince,
} from '../../shared/collect-lease-log.ts'
import { collectionLeaseSchema } from '../../shared/collector-command-schema.ts'
import { STATE_HOME_ENV } from '../../shared/state-directory.ts'
import { resetFixtureStore } from '../test/run-fixtures.ts'
import { collectionLeaseFacts } from './collect-lease-facts.ts'
import { db, writeTransaction } from './db.ts'
import { trackerProjects } from './ingest/trackers.ts'
import type { HostedOutboxReport } from './outbox.ts'
import type { HostedOutboxDrainSchedule } from './outbox-fast-cycle.ts'
import type { RegisteredProject } from './projects.ts'
import { acquireStoredLeaseIntent, releaseStoredLease } from './store-lease.ts'
import { hostedCreateTask } from './task-client.ts'

const {
  COLLECT_LEASE_MS,
  acquireLease,
  collectFastHostedOutbox,
  collectIncremental,
  deliverOperatorWaitingEmailsWhenAllowed,
  explicitRequestMayAcquire,
  formatCollectLeaseRefusal,
  releaseLease,
  leaseHolder,
  watch,
  watcherLive,
  watcherMayStartCycle,
  withLease,
} = await import('./collect.ts')
type WatcherAlive = import('./collect.ts').WatcherAlive

beforeAll(resetFixtureStore)

const refusalRemedy = `refusal: hub.collect-lease-held\ncleared by: retry the command; the collect lease is held only while one collection runs; see the holder with ${PLATFORM_SLUG} record lease`

test('the three refusal sites share holder age and remedy formatting', () => {
  const observation = { heldBy: 'collect:42', holderAgeMs: 12_500, waitedMs: 30_000 }
  expect(formatCollectLeaseRefusal('fresh task read was not performed', observation)).toBe(
    `fresh task read was not performed; holder: collect:42 for 12.5s\n${refusalRemedy}`,
  )
  expect(formatCollectLeaseRefusal('nothing collected', observation)).toBe(
    `nothing collected; holder: collect:42 for 12.5s\n${refusalRemedy}`,
  )
  expect(
    formatCollectLeaseRefusal(
      'collection stopped after runs, a running leg was allowed to finish',
      { heldBy: null, holderAgeMs: null, waitedMs: 0 },
    ),
  ).toBe(
    `collection stopped after runs, a running leg was allowed to finish; holder: unknown\n${refusalRemedy}`,
  )
  expect(
    formatCollectLeaseRefusal('nothing collected', {
      heldBy: null,
      holderAgeMs: null,
      waitedMs: 30_000,
      leaseUnreadable: true,
    }),
  ).toBe(`nothing collected; holder: the lease row could not be read\n${refusalRemedy}`)
})

describe('collect lease contention log', () => {
  const originalStateHome = process.env[STATE_HOME_ENV]
  let stateHome = ''

  beforeEach(() => {
    stateHome = mkdtempSync(join(tmpdir(), 'collect-lease-refusals-'))
    process.env[STATE_HOME_ENV] = stateHome
  })

  afterEach(() => {
    rmSync(stateHome, { recursive: true, force: true })
    if (originalStateHome === undefined) delete process.env[STATE_HOME_ENV]
    else process.env[STATE_HOME_ENV] = originalStateHome
  })

  test('a refused wait appends its observed holder once', async () => {
    expect(acquireLease('watcher')).toBeTrue()
    try {
      const result = await withLease('one-shot', async () => {}, 0)
      expect(result).toMatchObject({
        ran: false,
        heldBy: 'watcher',
        waitedMs: expect.any(Number),
        holderAgeMs: expect.any(Number),
      })
      expect(readCollectLeaseContentionSince('1970-01-01T00:00:00.000Z')).toEqual([
        {
          at: expect.any(String),
          waiter: 'one-shot',
          waitedMs: expect.any(Number),
          holder: 'watcher',
          holderAgeMs: expect.any(Number),
          outcome: 'refused',
          leaseUnreadable: false,
        },
      ])
    } finally {
      releaseLease('watcher')
    }
  })

  test('an unreadable lease refusal records that cause', async () => {
    writeTransaction((conn) =>
      conn
        .query(`INSERT OR REPLACE INTO setting(key,value) VALUES ('collect.lease', ?)`)
        .run(JSON.stringify({ holder: 42, until: Date.now() + 60_000 })),
    )
    try {
      const result = await withLease('unreadable-waiter', async () => {}, 0)
      expect(result).toMatchObject({ ran: false, leaseUnreadable: true })
      expect(
        readCollectLeaseContentionSince('1970-01-01T00:00:00.000Z').filter(
          (entry) => entry.waiter === 'unreadable-waiter',
        ),
      ).toEqual([
        {
          at: expect.any(String),
          waiter: 'unreadable-waiter',
          waitedMs: expect.any(Number),
          holder: null,
          holderAgeMs: null,
          outcome: 'refused',
          leaseUnreadable: true,
        },
      ])
    } finally {
      writeTransaction((conn) => conn.query(`DELETE FROM setting WHERE key='collect.lease'`).run())
    }
  })

  test('a wait that acquires records the most recently observed holder', async () => {
    expect(acquireLease('waiting-on-watcher')).toBeTrue()
    setTimeout(() => releaseLease('waiting-on-watcher'), 100)
    const result = await withLease('acquiring-waiter', async () => {}, 2_000)
    expect(result.ran).toBeTrue()
    expect(
      readCollectLeaseContentionSince('1970-01-01T00:00:00.000Z').filter(
        (entry) => entry.waiter === 'acquiring-waiter',
      ),
    ).toEqual([
      {
        at: expect.any(String),
        waiter: 'acquiring-waiter',
        waitedMs: expect.any(Number),
        holder: 'waiting-on-watcher',
        holderAgeMs: expect.any(Number),
        outcome: 'acquired',
        leaseUnreadable: false,
      },
    ])
  })

  test('a first-attempt acquire records no contention', async () => {
    expect((await withLease('first-try', async () => {}, 0)).ran).toBeTrue()
    expect(
      readCollectLeaseContentionSince('1970-01-01T00:00:00.000Z').filter(
        (entry) => entry.waiter === 'first-try',
      ),
    ).toEqual([])
  })

  test('a lost held lease records the losing and newer holders once', async () => {
    try {
      const result = await withLease(
        'losing-holder',
        async (guard) => {
          releaseLease('losing-holder')
          expect(acquireLease('newer-holder')).toBeTrue()
          guard.assertHeld('first')
        },
        0,
      )
      expect(result).toMatchObject({ ran: false, heldBy: 'newer-holder' })
      expect(
        readCollectLeaseContentionSince('1970-01-01T00:00:00.000Z').filter(
          (entry) => entry.waiter === 'losing-holder',
        ),
      ).toEqual([
        {
          at: expect.any(String),
          waiter: 'losing-holder',
          waitedMs: 0,
          holder: 'newer-holder',
          holderAgeMs: expect.any(Number),
          outcome: 'lost',
          leaseUnreadable: false,
        },
      ])
    } finally {
      releaseLease('newer-holder')
    }
  })

  test('a lost lease returns an unreadable tail observation', async () => {
    const stderr = spyOn(console, 'error').mockImplementation((message) => {
      if (String(message).startsWith('hub: collect lease hold holder="tail-losing-holder"')) {
        writeTransaction((conn) =>
          conn
            .query(`INSERT OR REPLACE INTO setting(key,value) VALUES ('collect.lease', ?)`)
            .run(JSON.stringify({ holder: 42, until: Date.now() + 60_000 })),
        )
      }
    })
    try {
      const result = await withLease(
        'tail-losing-holder',
        async (guard) => {
          releaseLease('tail-losing-holder')
          expect(acquireLease('tail-newer-holder')).toBeTrue()
          guard.assertHeld('first')
        },
        0,
      )
      expect(result).toMatchObject({
        ran: false,
        heldBy: 'tail-newer-holder',
        holderAgeMs: null,
        leaseUnreadable: true,
      })
    } finally {
      stderr.mockRestore()
      writeTransaction((conn) => conn.query(`DELETE FROM setting WHERE key='collect.lease'`).run())
    }
  })

  test('an older row defaults to a readable refusal', () => {
    appendFileSync(
      join(stateHome, 'collect-lease-refusals.jsonl'),
      `${JSON.stringify({
        at: '2026-10-28T10:00:00.000Z',
        waiter: 'legacy-waiter',
        waitedMs: 30_000,
        holder: 'legacy-holder',
        holderAgeMs: 35_000,
      })}\n`,
    )
    expect(readCollectLeaseContentionSince('2026-10-28T00:00:00.000Z')).toEqual([
      {
        at: '2026-10-28T10:00:00.000Z',
        waiter: 'legacy-waiter',
        waitedMs: 30_000,
        holder: 'legacy-holder',
        holderAgeMs: 35_000,
        outcome: 'refused',
        leaseUnreadable: false,
      },
    ])
  })
  test('a hold below the log floor is not recorded', async () => {
    expect((await withLease('quick-hold', async () => {}, 0)).ran).toBeTrue()
    expect(
      readCollectLeaseHoldsSince('1970-01-01T00:00:00.000Z').filter(
        (hold) => hold.holder === 'quick-hold',
      ),
    ).toEqual([])
  })
})

const waitingOutboxReport = (): HostedOutboxReport => ({
  queued: 1,
  sent: 0,
  rejected: 0,
  quarantined: 0,
  dropped: 0,
  waitingOnRouting: { unregistered: 1 },
  skippedCapability: false,
})

test('watch builds a refusing outbox schedule for a non-installation store', async () => {
  const previousHostedUrl = process.env.BOTTEGA_HOSTED_URL
  const previousStateHome = process.env[STATE_HOME_ENV]
  const otherStateHome = mkdtempSync(join(tmpdir(), 'hub-non-installation-watch-'))
  const log = spyOn(console, 'log').mockImplementation(() => {})
  process.env.BOTTEGA_HOSTED_URL = 'https://hub.example.test'
  process.env[STATE_HOME_ENV] = otherStateHome
  let observed: HostedOutboxDrainSchedule<HostedOutboxReport> | null | undefined
  let initialized!: () => void
  const ready = new Promise<void>((resolve) => (initialized = resolve))
  const stop = watch('non-installation-watch', undefined, {
    initial: async (_guard, schedule) => {
      observed = schedule
      const report = await schedule!.slow()
      initialized()
      return [{ source: 'hosted outbox', ok: true, durationMs: 0, hostedOutbox: report }]
    },
  })
  try {
    await ready
    expect(observed).not.toBeNull()
    await waitFor(() => log.mock.calls.length > 0)
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(
        'skipped: hosted delivery is off because this store is not the installation store',
      ),
    )
  } finally {
    await stop()
    log.mockRestore()
    if (previousHostedUrl === undefined) delete process.env.BOTTEGA_HOSTED_URL
    else process.env.BOTTEGA_HOSTED_URL = previousHostedUrl
    if (previousStateHome === undefined) delete process.env[STATE_HOME_ENV]
    else process.env[STATE_HOME_ENV] = previousStateHome
    rmSync(otherStateHome, { recursive: true, force: true })
  }
})

test('a non-installation store does not deliver operator waiting emails', async () => {
  let deliveries = 0
  await deliverOperatorWaitingEmailsWhenAllowed('hosted delivery is off', async () => {
    deliveries++
  })
  expect(deliveries).toBe(0)
})

async function waitFor(check: () => boolean) {
  for (let attempt = 0; attempt < 100 && !check(); attempt++) await Bun.sleep(1)
  expect(check()).toBeTrue()
}

function intentHolder(): string | null {
  const row = db()
    .query<{ value: string }, []>(`SELECT value FROM setting WHERE key='collect.lease.intent'`)
    .get()
  return row ? (JSON.parse(row.value) as { holder: string }).holder : null
}

function watcherAlive(): WatcherAlive | null {
  const row = db()
    .query<{ value: string }, []>(`SELECT value FROM setting WHERE key='collect.watch.alive'`)
    .get()
  return row ? JSON.parse(row.value) : null
}

describe('watch cycle start decision', () => {
  const facts = {
    leaseHolder: null,
    intentHolder: null,
    intentUntil: null,
    now: 1_000,
  }

  test('starts without a waiter intent', () => {
    expect(watcherMayStartCycle('watcher', facts)).toBeTrue()
  })

  test("does not start for another holder's live intent", () => {
    expect(
      watcherMayStartCycle('watcher', {
        ...facts,
        intentHolder: 'explicit',
        intentUntil: 1_001,
      }),
    ).toBeFalse()
  })

  test('starts when another holder intent has expired', () => {
    expect(
      watcherMayStartCycle('watcher', {
        ...facts,
        intentHolder: 'explicit',
        intentUntil: 1_000,
      }),
    ).toBeTrue()
  })

  test('starts for its own live intent', () => {
    expect(
      watcherMayStartCycle('watcher', {
        ...facts,
        intentHolder: 'watcher',
        intentUntil: 1_001,
      }),
    ).toBeTrue()
  })
})

describe('explicit request start decision', () => {
  const facts = {
    leaseHolder: 'watcher',
    intentHolder: null,
    intentUntil: null,
    now: 1_000,
  }

  test('allows requests without a waiter intent', () => {
    expect(explicitRequestMayAcquire('explicit', facts)).toBeTrue()
  })

  test("waits behind another holder's live intent", () => {
    expect(
      explicitRequestMayAcquire('explicit', {
        ...facts,
        intentHolder: 'other-explicit',
        intentUntil: 1_001,
      }),
    ).toBeFalse()
  })

  test('allows its own, expired, or invalid intent', () => {
    expect(
      explicitRequestMayAcquire('explicit', {
        ...facts,
        intentHolder: 'explicit',
        intentUntil: 1_001,
      }),
    ).toBeTrue()
    expect(
      explicitRequestMayAcquire('explicit', {
        ...facts,
        intentHolder: 'other-explicit',
        intentUntil: 1_000,
      }),
    ).toBeTrue()
    expect(
      explicitRequestMayAcquire('explicit', {
        ...facts,
        intentHolder: 'other-explicit',
        intentUntil: null,
      }),
    ).toBeTrue()
  })
})

describe('collect lease', () => {
  const localCollectors = ['runs', 'transcripts', 'git', 'tasks']
  test('an expired stored waiter intent lets the watcher acquire', () => {
    const intentKey = 'collect.lease.intent'
    try {
      expect(acquireStoredLeaseIntent(intentKey, 'abandoned-waiter', Date.now() - 1)).toBeTrue()
      expect(acquireLease('watcher-after-abandoned-waiter')).toBeTrue()
      expect(leaseHolder()).toBe('watcher-after-abandoned-waiter')
    } finally {
      releaseLease('watcher-after-abandoned-waiter')
      releaseStoredLease(intentKey, 'abandoned-waiter')
    }
  })

  test('collection lease facts give the command its holder and exact local collectors', async () => {
    const now = Date.now()
    expect(acquireLease('fixture-holder')).toBeTrue()
    try {
      expect(
        collectionLeaseSchema.parse(
          await collectionLeaseFacts(now, {
            hostedUrl: () => undefined,
            trackerProjects: () => [],
          }),
        ),
      ).toMatchObject({
        free: false,
        holder: 'fixture-holder',
        expectedCollectors: localCollectors,
        skippedCollectors: [],
      })
    } finally {
      releaseLease('fixture-holder')
    }
    expect(collectionLeaseSchema.parse(await collectionLeaseFacts()).free).toBeTrue()
  })

  test('hosted lease expects the tracker with credentials and names the skipped tracker', async () => {
    const tracker = (name: string): RegisteredProject => ({
      record_id: Bun.randomUUIDv7(),
      name,
      path: '/fixture',
      stack: null,
      canon: true,
      repository: true,
      settings: { tracker: { protocol: 'array-mcp' } },
    })
    const lease = collectionLeaseSchema.parse(
      await collectionLeaseFacts(Date.now(), {
        hostedUrl: () => 'https://record.example.test',
        trackerProjects: () => [tracker('ready'), tracker('missing')],
        readCredentials: async (project) =>
          project === 'ready' ? { url: 'https://tracker.example.test', token: 'fixture' } : null,
      }),
    )
    expect(lease.expectedCollectors).toEqual([
      ...localCollectors,
      'hosted outbox',
      'hosted changes',
      'tasks:ready',
    ])
    expect(lease.skippedCollectors).toEqual([
      {
        project: 'missing',
        reason: 'no missing/mcp/url and missing/mcp/token in the config store',
      },
    ])
  })

  test('only one holder at a time', () => {
    expect(acquireLease('a')).toBe(true)
    expect(acquireLease('b')).toBe(false)
    expect(leaseHolder()).toBe('a')
    releaseLease('a')
    expect(acquireLease('b')).toBe(true)
    releaseLease('b')
  })

  test('a one-shot collect waits for the lease instead of racing it', async () => {
    // This is the bug: `bottega record pull` called collect() directly and never took
    // the lease, so it interleaved with the server's watcher while the
    // transcripts leg was clearing and rewriting a session's spans. Two
    // identical collects beside `bottega dashboard start` disagreed by two hours.
    acquireLease('watcher')
    let ran = false
    const pending = withLease(
      'one-shot',
      async () => {
        ran = true
      },
      300,
    )
    expect(intentHolder()).toBe('one-shot')
    const r = await pending
    expect(r.ran).toBe(false)
    expect(ran).toBe(false)
    if (!r.ran) expect(r.heldBy).toBe('watcher')
    expect(intentHolder()).toBeNull()
    releaseLease('watcher')
  })

  test('and proceeds once the holder hands it back', async () => {
    acquireLease('watcher')
    setTimeout(() => releaseLease('watcher'), 100)
    let ran = false
    const r = await withLease(
      'one-shot',
      async () => {
        ran = true
      },
      5000,
    )
    expect(r.ran).toBe(true)
    expect(ran).toBe(true)
    // Handed back on the way out, so the next collector is not made to wait.
    expect(leaseHolder()).toBeNull()
  })

  test('the lease is released even when the collect throws', async () => {
    await expect(
      withLease(
        'boom',
        async () => {
          throw new Error('leg failed')
        },
        500,
      ),
    ).rejects.toThrow('leg failed')
    expect(leaseHolder()).toBeNull()
  })

  test('a watch cycle releases the lease before stop', async () => {
    let cycleFinished!: () => void
    const finished = new Promise<void>((resolve) => {
      cycleFinished = resolve
    })
    const stop = watch('watcher', undefined, {
      initial: async (): Promise<undefined> => {
        cycleFinished()
      },
      fast: async () => undefined,
      slow: async () => undefined,
    })
    await finished
    await Bun.sleep(0)

    let explicitRan = false
    const result = await withLease(
      'explicit',
      async () => {
        explicitRan = true
      },
      0,
    )
    expect(result.ran).toBeTrue()
    expect(explicitRan).toBeTrue()
    await stop()
  })

  test('a watcher blocked at startup runs its full first cycle when the lease clears', async () => {
    const callbacks: Array<() => void> = []
    const interval = spyOn(globalThis, 'setInterval').mockImplementation(((
      callback: () => void,
    ) => {
      callbacks.push(callback)
      return callbacks.length as unknown as ReturnType<typeof setInterval>
    }) as unknown as typeof setInterval)
    const cycles: string[] = []
    expect(acquireLease('previous')).toBeTrue()
    const stop = watch('replacement', undefined, {
      initial: async () => {
        return void cycles.push('initial') as undefined
      },
      fast: async () => {
        return void cycles.push('fast') as undefined
      },
      slow: async () => {
        return void cycles.push('slow') as undefined
      },
    })
    try {
      releaseLease('previous')
      callbacks[0]!()
      expect(cycles).toEqual(['initial'])
    } finally {
      await stop()
      interval.mockRestore()
    }
  })

  test('watch writes its heartbeat on the first pass and removes it on clean stop', async () => {
    let cycleFinished!: () => void
    const finished = new Promise<void>((resolve) => {
      cycleFinished = resolve
    })
    const before = Date.now()
    const stop = watch('heartbeat-watch', undefined, {
      initial: async (): Promise<undefined> => {
        cycleFinished()
      },
      fast: async () => undefined,
      slow: async () => undefined,
    })
    await finished

    expect(watcherAlive()).toMatchObject({ holder: 'heartbeat-watch', pid: process.pid })
    expect(Date.parse(watcherAlive()!.at)).toBeGreaterThanOrEqual(before)
    await stop()
    expect(watcherAlive()).toBeNull()
  })

  test('a busy watch cycle refreshes its heartbeat on a later fast tick', async () => {
    const callbacks: Array<() => void> = []
    const interval = spyOn(globalThis, 'setInterval').mockImplementation(((
      callback: () => void,
    ) => {
      callbacks.push(callback)
      return callbacks.length as unknown as ReturnType<typeof setInterval>
    }) as unknown as typeof setInterval)
    let started!: () => void
    const didStart = new Promise<void>((resolve) => (started = resolve))
    let finish!: () => void
    const canFinish = new Promise<void>((resolve) => (finish = resolve))
    const stop = watch('busy-heartbeat-watch', undefined, {
      initial: async (): Promise<undefined> => {
        started()
        await canFinish
      },
      fast: async () => undefined,
      slow: async () => undefined,
    })
    try {
      await didStart
      const firstAt = watcherAlive()!.at
      await Bun.sleep(2)
      callbacks[1]!()
      await waitFor(() => watcherAlive()?.at !== firstAt)
      expect(Date.parse(watcherAlive()!.at)).toBeGreaterThan(Date.parse(firstAt))
    } finally {
      finish()
      await stop()
      interval.mockRestore()
    }
  })

  test('a watch heartbeat leaves every one-shot tracker to the watcher', async () => {
    let cycleFinished!: () => void
    const finished = new Promise<void>((resolve) => (cycleFinished = resolve))
    const stop = watch('selection-watch', undefined, {
      initial: async (): Promise<undefined> => {
        cycleFinished()
      },
      fast: async () => undefined,
      slow: async () => undefined,
    })
    try {
      await finished
      await waitFor(() => leaseHolder() === null)
      expect(watcherLive(JSON.stringify(watcherAlive()), Date.now())).toBeTrue()
      const tasks = (await collectIncremental()).find((leg) => leg.source === 'tasks')
      expect(tasks).toMatchObject({
        ok: true,
        trackerCounts: {
          read: 0,
          skippedFresh: 0,
          leftToWatcher: trackerProjects().length,
          unreportedParentProjects: [],
          ambiguousParentProjects: [],
        },
      })
    } finally {
      await stop()
    }
  })

  test('watch reports a failed heartbeat write and still runs the cycle', async () => {
    writeTransaction((conn) =>
      conn.exec(`
        CREATE TRIGGER refuse_watcher_heartbeat
        BEFORE INSERT ON setting
        WHEN NEW.key = 'collect.watch.alive'
        BEGIN
          SELECT RAISE(FAIL, 'heartbeat refused');
        END
      `),
    )
    let cycleRan = false
    let report!: (error: Error) => void
    const reported = new Promise<Error>((resolve) => (report = resolve))
    const stop = watch('failing-heartbeat-watch', report, {
      initial: async (): Promise<undefined> => {
        cycleRan = true
      },
      fast: async () => undefined,
      slow: async () => undefined,
    })
    try {
      expect((await reported).message).toContain('heartbeat refused')
      await Bun.sleep(0)
      expect(cycleRan).toBeTrue()
      expect(watcherAlive()).toBeNull()
    } finally {
      writeTransaction((conn) => conn.exec('DROP TRIGGER refuse_watcher_heartbeat'))
      await stop()
    }
  })

  test("watch writes no heartbeat when another holder's lease prevents its cycle", async () => {
    expect(acquireLease('heartbeat-competitor')).toBeTrue()
    let ran = false
    const stop = watch('blocked-heartbeat-watch', undefined, {
      initial: async (): Promise<undefined> => {
        ran = true
      },
      fast: async () => undefined,
      slow: async () => undefined,
    })
    try {
      await Bun.sleep(0)
      expect(ran).toBeFalse()
      expect(watcherAlive()).toBeNull()
    } finally {
      await stop()
      releaseLease('heartbeat-competitor')
    }
  })

  test('a waiting explicit request takes the next turn from watch', async () => {
    const callbacks: Array<() => void> = []
    const interval = spyOn(globalThis, 'setInterval').mockImplementation(((
      callback: () => void,
    ) => {
      callbacks.push(callback)
      return callbacks.length as unknown as ReturnType<typeof setInterval>
    }) as unknown as typeof setInterval)
    let finishInitial!: () => void
    const initialCanFinish = new Promise<void>((resolve) => (finishInitial = resolve))
    let initialStarted!: () => void
    const didStartInitial = new Promise<void>((resolve) => (initialStarted = resolve))
    let finishExplicit!: () => void
    const explicitCanFinish = new Promise<void>((resolve) => (finishExplicit = resolve))
    let explicitStarted!: () => void
    const didStartExplicit = new Promise<void>((resolve) => (explicitStarted = resolve))
    let watcherCycles = 0
    const stop = watch('turn-watch', undefined, {
      initial: async (): Promise<undefined> => {
        watcherCycles++
        initialStarted()
        await initialCanFinish
      },
      fast: async (): Promise<undefined> => {
        watcherCycles++
      },
      slow: async () => undefined,
    })
    try {
      await didStartInitial
      const explicit = withLease(
        'turn-explicit',
        async () => {
          expect(intentHolder()).toBeNull()
          explicitStarted()
          await explicitCanFinish
        },
        1_000,
      )
      expect(intentHolder()).toBe('turn-explicit')

      finishInitial()
      await waitFor(() => leaseHolder() === null)
      callbacks[1]!()
      await Bun.sleep(0)
      expect(watcherCycles).toBe(1)

      await didStartExplicit
      expect(leaseHolder()).toBe('turn-explicit')
      expect(watcherCycles).toBe(1)
      finishExplicit()
      expect((await explicit).ran).toBeTrue()

      callbacks[1]!()
      await waitFor(() => watcherCycles === 2)
    } finally {
      finishInitial()
      finishExplicit()
      await stop()
      interval.mockRestore()
    }
  })

  test('a long one-shot renews until its callback finishes', async () => {
    let now = Date.now()
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    let finish!: () => void
    const canFinish = new Promise<void>((resolve) => (finish = resolve))
    let started!: () => void
    const didStart = new Promise<void>((resolve) => (started = resolve))
    try {
      const running = withLease(
        'long-one-shot',
        async () => {
          started()
          await canFinish
          return [
            {
              source: 'runs',
              ok: true as const,
              durationMs: 2000,
              metrics: { examined: 3, written: 1, unchanged: 2 },
            },
          ]
        },
        0,
        5,
        (legs) => legs,
      )
      await didStart
      now += COLLECT_LEASE_MS + 1
      await Bun.sleep(10)
      expect(acquireLease('competitor')).toBeFalse()
      finish()
      expect((await running).ran).toBeTrue()
      expect(
        readCollectLeaseHoldsSince('1970-01-01T00:00:00.000Z').filter(
          (hold) => hold.holder === 'long-one-shot',
        ),
      ).toEqual([
        {
          at: expect.any(String),
          holder: 'long-one-shot',
          heldMs: COLLECT_LEASE_MS + 1,
          legs: '"runs"=2000ms examined=3 written=1 unchanged=2',
        },
      ])
      expect(acquireLease('competitor')).toBeTrue()
      releaseLease('competitor')
    } finally {
      clock.mockRestore()
    }
  })

  test('a long watch cycle renews until its work finishes', async () => {
    let now = Date.now()
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    let finish!: () => void
    const canFinish = new Promise<void>((resolve) => (finish = resolve))
    let started!: () => void
    const didStart = new Promise<void>((resolve) => (started = resolve))
    const stop = watch('long-watch', undefined, {
      initial: async (): Promise<undefined> => {
        started()
        await canFinish
      },
      fast: async () => undefined,
      slow: async () => undefined,
      renewEveryMs: 5,
    })
    try {
      await didStart
      now += COLLECT_LEASE_MS + 1
      await Bun.sleep(10)
      expect(acquireLease('competitor')).toBeFalse()
      finish()
      await stop()
      expect(acquireLease('competitor')).toBeTrue()
      releaseLease('competitor')
    } finally {
      clock.mockRestore()
    }
  })

  test('a watch cycle that loses its lease stops before the next leg', async () => {
    const legs: string[] = []
    let report!: (error: Error) => void
    const reported = new Promise<Error>((resolve) => (report = resolve))
    const stop = watch('losing-watch', report, {
      initial: async (guard): Promise<undefined> => {
        legs.push('first')
        releaseLease('losing-watch')
        expect(acquireLease('takeover')).toBeTrue()
        guard.assertHeld('first')
        legs.push('second')
      },
      fast: async () => undefined,
      slow: async () => undefined,
    })
    try {
      const error = await reported
      expect(error.message).toContain('collection stopped after first')
      expect(error.message).toContain('holder: takeover')
      expect(error.message).toContain(refusalRemedy)
      expect(legs).toEqual(['first'])
    } finally {
      releaseLease('takeover')
      await stop()
    }
  })

  test('watch shares hosted outbox state between its slow and fast cycles', async () => {
    const previousHostedUrl = process.env.BOTTEGA_HOSTED_URL
    process.env.BOTTEGA_HOSTED_URL = 'https://hub.example.test'
    const callbacks: Array<() => void> = []
    const interval = spyOn(globalThis, 'setInterval').mockImplementation(((
      callback: () => void,
    ) => {
      callbacks.push(callback)
      return callbacks.length as unknown as ReturnType<typeof setInterval>
    }) as unknown as typeof setInterval)
    let initialized!: () => void
    const ready = new Promise<void>((resolve) => (initialized = resolve))
    let drains = 0
    let now = '2026-10-12T12:00:02.000Z'
    let newestQueuedAt = '2026-10-12T12:00:01.000Z'
    const stop = watch('shared-outbox-watch', undefined, {
      initial: async () => {
        initialized()
        return undefined
      },
      outbox: async () => {
        drains++
        return waitingOutboxReport()
      },
      outboxClock: () => now,
      slow: async (_guard, schedule): Promise<undefined> => {
        await schedule!.slow()
      },
      fast: async (_guard, schedule): Promise<undefined> => {
        await schedule!.fast({ pendingCount: 1, newestQueuedAt })
      },
    })
    try {
      await ready
      await Bun.sleep(0)
      const fastCycle = callbacks[1]!
      const slowCycle = callbacks[2]!
      slowCycle()
      await waitFor(() => drains === 1)
      await waitFor(() => leaseHolder() === null)
      fastCycle()
      await waitFor(() => leaseHolder() === null)
      expect(drains).toBe(1)

      newestQueuedAt = '2026-10-12T12:00:02.000Z'
      now = '2026-10-12T12:00:03.000Z'
      fastCycle()
      await waitFor(() => drains === 2)
      await waitFor(() => leaseHolder() === null)
      fastCycle()
      await waitFor(() => leaseHolder() === null)
      expect(drains).toBe(2)
    } finally {
      await stop()
      interval.mockRestore()
      if (previousHostedUrl === undefined) delete process.env.BOTTEGA_HOSTED_URL
      else process.env.BOTTEGA_HOSTED_URL = previousHostedUrl
    }
  })

  test('a timed-out hosted drain releases watch for the next local cycle', async () => {
    const previousHostedUrl = process.env.BOTTEGA_HOSTED_URL
    process.env.BOTTEGA_HOSTED_URL = 'https://hub.example.test'
    const callbacks: Array<() => void> = []
    const interval = spyOn(globalThis, 'setInterval').mockImplementation(((
      callback: () => void,
    ) => {
      callbacks.push(callback)
      return callbacks.length as unknown as ReturnType<typeof setInterval>
    }) as unknown as typeof setInterval)
    let initialized!: () => void
    const ready = new Promise<void>((resolve) => (initialized = resolve))
    let localCycles = 0
    let completedCycles = 0
    const errors: Error[] = []
    const stop = watch('deadline-outbox-watch', (error) => errors.push(error), {
      initial: async () => {
        initialized()
        return undefined
      },
      outbox: async () => {
        await hostedCreateTask(
          {},
          {
            baseUrl: 'https://hub.example.test',
            token: 'test',
            recordSpace: 'space-test',
            fetch: async () => await new Promise<Response>(() => {}),
            requestDeadlineMs: 5,
          },
        )
        return waitingOutboxReport()
      },
      outboxClock: () => '2026-10-12T12:00:02.000Z',
      fast: async (guard, schedule): Promise<undefined> => {
        localCycles++
        await collectFastHostedOutbox(
          schedule!,
          {
            pending: () => ({
              pendingCount: 1,
              newestQueuedAt: '2026-10-12T12:00:01.000Z',
            }),
          },
          guard,
        )
        completedCycles++
      },
      slow: async () => undefined,
    })
    try {
      await ready
      await Bun.sleep(0)
      const fastCycle = callbacks[1]!
      fastCycle()
      await waitFor(() => completedCycles === 1)
      await waitFor(() => leaseHolder() === null)
      fastCycle()
      await waitFor(() => completedCycles === 2)
      await waitFor(() => leaseHolder() === null)
      expect(localCycles).toBe(2)
      expect(errors).toEqual([])
    } finally {
      await stop()
      interval.mockRestore()
      if (previousHostedUrl === undefined) delete process.env.BOTTEGA_HOSTED_URL
      else process.env.BOTTEGA_HOSTED_URL = previousHostedUrl
    }
  })
})
