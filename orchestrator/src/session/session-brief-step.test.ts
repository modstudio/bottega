import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { OpenSession } from './session-brief.ts'
import { briefOpenSessions } from './session-brief-step.ts'

const session = (id: string): OpenSession => ({
  session: id,
  harness: 'claude-code',
  pid: 42,
  presence: null,
})

test('three open sessions are briefed in parallel and recorded before the step returns', async () => {
  const active: string[] = []
  const releases: Array<() => void> = []
  const recorded: Array<readonly { session: string; reason: string }[]> = []
  const resultPromise = briefOpenSessions(
    { boundMs: 300_000, retryCommand: `${PLATFORM_SLUG} machine sleep --if-idle` },
    {
      list: () => [session('one'), session('two'), session('three')],
      write: async (candidate) => {
        active.push(candidate.session)
        await new Promise<void>((resolve) => releases.push(resolve))
      },
      now: () => 100,
      scheduleDeadline: () => () => {},
      writeMissing: (missing) => {
        recorded.push(missing)
      },
    },
  )
  await Promise.resolve()
  expect(active).toEqual(['one', 'two', 'three'])
  for (const release of releases) release()

  expect(await resultPromise).toEqual({
    briefed: ['one', 'two', 'three'],
    missing: [],
    elapsedMs: 0,
    diagnostic: null,
  })
  expect(recorded).toEqual([[]])
})

test('the shared deadline aborts a hung writer and reports fake-clock elapsed time', async () => {
  let now = 1_000
  let elapse!: () => void
  let stopped = false
  const resultPromise = briefOpenSessions(
    { boundMs: 5_000, retryCommand: `${PLATFORM_SLUG} machine sleep --if-idle` },
    {
      list: () => [session('hung')],
      write: async (_candidate, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              stopped = true
              reject(
                new Error(
                  `summarize run stopped\nremedy: retry ${PLATFORM_SLUG} session brief hung`,
                ),
              )
            },
            { once: true },
          )
        }),
      now: () => now,
      scheduleDeadline: (_milliseconds, elapsed) => {
        elapse = elapsed
        return () => {}
      },
      writeMissing: () => {},
    },
  )
  now = 6_000
  elapse()
  const result = await resultPromise

  expect(stopped).toBe(true)
  expect(result.elapsedMs).toBe(5_000)
  expect(result.missing).toEqual([
    {
      session: 'hung',
      reason: `summarize run stopped\nremedy: retry ${PLATFORM_SLUG} session brief hung`,
    },
  ])
})

test('a writer that ignores abort is missing after the settlement grace', async () => {
  let now = 1_000
  const scheduled: Array<{ milliseconds: number; elapsed: () => void }> = []
  const resultPromise = briefOpenSessions(
    { boundMs: 5_000, retryCommand: `${PLATFORM_SLUG} machine sleep --if-idle` },
    {
      list: () => [session('unsettled')],
      write: async () => new Promise(() => {}),
      now: () => now,
      scheduleDeadline: (milliseconds, elapsed) => {
        scheduled.push({ milliseconds, elapsed })
        return () => {}
      },
      writeMissing: () => {},
    },
  )
  expect(scheduled[0]?.milliseconds).toBe(5_000)
  now = 6_000
  scheduled[0]!.elapsed()
  for (let turn = 0; turn < 5 && scheduled.length < 2; turn++) await Promise.resolve()
  expect(scheduled[1]?.milliseconds).toBe(40_000)
  now = 46_000
  scheduled[1]!.elapsed()

  const result = await resultPromise
  expect(result.elapsedMs).toBe(45_000)
  expect(result.missing).toEqual([
    {
      session: 'unsettled',
      reason: expect.stringContaining(
        `session brief writer for session unsettled did not settle within 40000ms after it was aborted`,
      ),
    },
  ])
  expect(result.missing[0]!.reason).toContain(`retry ${PLATFORM_SLUG} session brief unsettled`)
})

test('an unsettled writer uses the per-session retry command for a non-sleep caller', async () => {
  const scheduled: Array<() => void> = []
  const resultPromise = briefOpenSessions(
    { boundMs: 5_000, retryCommand: `${PLATFORM_SLUG} session brief --all` },
    {
      list: () => [session('unsettled')],
      write: async () => new Promise(() => {}),
      now: () => 100,
      scheduleDeadline: (_milliseconds, elapsed) => {
        scheduled.push(elapsed)
        return () => {}
      },
      writeMissing: () => {},
    },
  )
  scheduled[0]!()
  for (let turn = 0; turn < 5 && scheduled.length < 2; turn++) await Promise.resolve()
  scheduled[1]!()

  const result = await resultPromise
  expect(result.missing[0]!.reason).toContain(
    `then retry ${PLATFORM_SLUG} session brief unsettled`,
  )
})

test('listing and missing-file failures become diagnostics instead of throws', async () => {
  const result = await briefOpenSessions(
    { boundMs: 5_000, retryCommand: `${PLATFORM_SLUG} machine sleep --if-idle` },
    {
      list: () => {
        throw new Error('registry unreadable')
      },
      now: () => 100,
      writeMissing: () => {
        throw new Error('state directory read-only')
      },
    },
  )

  expect(result.briefed).toEqual([])
  expect(result.missing).toEqual([])
  expect(result.diagnostic).toContain('registry unreadable')
  expect(result.diagnostic).toContain('state directory read-only')
})

test('diagnostics retain each caller retry command', async () => {
  const retryCommands = [
    `${PLATFORM_SLUG} machine sleep --if-idle`,
    `${PLATFORM_SLUG} session brief registry-retry`,
    `${PLATFORM_SLUG} session brief deadline-retry`,
    `${PLATFORM_SLUG} session brief cleanup-retry`,
    `${PLATFORM_SLUG} session brief settlement-retry`,
  ] as const
  const retry = (index: number) => `then retry ${retryCommands[index]}`
  const diagnostics: Array<string | null> = []

  let clockReads = 0
  diagnostics.push(
    (
      await briefOpenSessions(
        { boundMs: 5_000, retryCommand: retryCommands[0] },
        {
          list: () => [],
          now: () => {
            clockReads += 1
            if (clockReads === 2) throw new Error('clock unavailable')
            return 100
          },
          scheduleDeadline: () => () => {},
          writeMissing: () => {},
        },
      )
    ).diagnostic,
  )

  diagnostics.push(
    (
      await briefOpenSessions(
        { boundMs: 5_000, retryCommand: retryCommands[1] },
        {
          list: () => {
            throw new Error('registry unreadable')
          },
          now: () => 100,
          writeMissing: () => {
            throw new Error('state directory read-only')
          },
        },
      )
    ).diagnostic,
  )
  diagnostics.push(
    (
      await briefOpenSessions(
        { boundMs: 5_000, retryCommand: retryCommands[2] },
        {
          list: () => [],
          now: () => 100,
          scheduleDeadline: () => {
            throw new Error('timer unavailable')
          },
          writeMissing: () => {},
        },
      )
    ).diagnostic,
  )
  diagnostics.push(
    (
      await briefOpenSessions(
        { boundMs: 5_000, retryCommand: retryCommands[3] },
        {
          list: () => [],
          now: () => 100,
          scheduleDeadline: () => () => {
            throw new Error('timer could not be cleared')
          },
          writeMissing: () => {
            throw new Error('state directory read-only')
          },
        },
      )
    ).diagnostic,
  )
  let schedules = 0
  diagnostics.push(
    (
      await briefOpenSessions(
        { boundMs: 5_000, retryCommand: retryCommands[4] },
        {
          list: () => [session('unsettled')],
          write: async () => new Promise(() => {}),
          now: () => 100,
          scheduleDeadline: (_milliseconds, elapsed) => {
            schedules += 1
            if (schedules === 1) {
              elapsed()
              return () => {}
            }
            throw new Error('settlement timer unavailable')
          },
          writeMissing: () => {},
        },
      )
    ).diagnostic,
  )

  expect(diagnostics).toEqual([
    `session brief clock could not be read: clock unavailable\nremedy: correct the machine clock failure, ${retry(0)}`,
    `open sessions could not be listed: registry unreadable\nremedy: correct the reported session registry error, ${retry(1)}; the stale missing-session list could not be cleared: state directory read-only\nremedy: correct the orchestrator state directory, ${retry(1)}`,
    `session brief deadline could not be scheduled: timer unavailable\nremedy: correct the machine timer failure, ${retry(2)}; session brief writer settlement grace could not be scheduled: timer unavailable\nremedy: correct the machine timer failure, ${retry(2)}`,
    `session brief deadline could not be cleared: timer could not be cleared\nremedy: correct the machine timer failure, ${retry(3)}; missing session briefs could not be recorded: state directory read-only\nremedy: correct the orchestrator state directory, ${retry(3)}`,
    `session brief writer settlement grace could not be scheduled: settlement timer unavailable\nremedy: correct the machine timer failure, ${retry(4)}`,
  ])
  diagnostics.forEach((diagnostic, index) => {
    expect(diagnostic?.endsWith(retry(index))).toBe(true)
  })
})

test('the missing-session writer matches the hook wire-format fixture', async () => {
  const expected = JSON.parse(
    readFileSync(join(import.meta.dir, '../../test/fixtures/session-brief-missing.json'), 'utf8'),
  ) as Array<{ session: string; reason: string }>
  const state = mkdtempSync(join(tmpdir(), 'session-brief-missing-'))
  const originalStateHome = process.env.BOTTEGA_STATE_HOME
  process.env.BOTTEGA_STATE_HOME = state
  try {
    await briefOpenSessions(
      { boundMs: 5_000, retryCommand: `${PLATFORM_SLUG} machine sleep --if-idle` },
      {
        list: () => expected.map((item) => session(item.session)),
        write: async (candidate) => {
          throw new Error(expected.find((item) => item.session === candidate.session)!.reason)
        },
        now: () => 100,
        scheduleDeadline: () => () => {},
      },
    )
    const written = readFileSync(join(state, 'orchestrator', 'session-brief-missing.json'), 'utf8')
    expect(JSON.parse(written)).toEqual(expected)
  } finally {
    if (originalStateHome === undefined) delete process.env.BOTTEGA_STATE_HOME
    else process.env.BOTTEGA_STATE_HOME = originalStateHome
    rmSync(state, { recursive: true, force: true })
  }
})
