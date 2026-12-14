import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { OpenSession } from './session-brief.ts'
import {
  briefOpenSessions,
  briefStepDeadline,
  sessionBriefStepResult,
} from './session-brief-step.ts'

const session = (id: string): OpenSession => ({
  session: id,
  harness: 'claude-code',
  pid: 42,
  presence: null,
})

test('brief step deadline and result arithmetic are pure', () => {
  expect(briefStepDeadline(100, 50)).toBe(150)
  expect(
    sessionBriefStepResult(
      [
        { session: 'one', status: 'briefed' },
        { session: 'two', status: 'missing', reason: 'failed' },
      ],
      100,
      145,
    ),
  ).toEqual({
    briefed: ['one'],
    missing: [{ session: 'two', reason: 'failed' }],
    elapsedMs: 45,
    diagnostic: null,
  })
})

test('three open sessions are briefed in parallel and recorded before the step returns', async () => {
  const active: string[] = []
  const releases: Array<() => void> = []
  const recorded: Array<readonly { session: string; reason: string }[]> = []
  const resultPromise = briefOpenSessions(
    { boundMs: 300_000 },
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
    { boundMs: 5_000 },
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

test('listing and missing-file failures become diagnostics instead of throws', async () => {
  const result = await briefOpenSessions(
    { boundMs: 5_000 },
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

test('a deadline adapter failure aborts writers and returns a diagnostic', async () => {
  let aborted = false
  const result = await briefOpenSessions(
    { boundMs: 5_000 },
    {
      list: () => [session('one')],
      write: async (_candidate, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              aborted = true
              reject(new Error('stopped'))
            },
            { once: true },
          )
        }),
      scheduleDeadline: () => {
        throw new Error('timer unavailable')
      },
      writeMissing: () => {},
    },
  )

  expect(aborted).toBe(true)
  expect(result.missing).toEqual([{ session: 'one', reason: 'stopped' }])
  expect(result.diagnostic).toContain('timer unavailable')
})
