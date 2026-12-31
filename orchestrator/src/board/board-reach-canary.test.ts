import { expect, test } from 'bun:test'
import {
  type BoardCanaryFacts,
  classifyCanaryTarget,
  isCanaryAcknowledgement,
  summarizeCanaryTargets,
} from './board-reach-canary.ts'

const quiet: BoardCanaryFacts = {
  acknowledgedAfterSeconds: null,
  deliveredAgeSeconds: null,
  presenceRow: true,
  local: true,
  registryState: 'busy',
  relayEnabled: true,
  relayStatus: 'delivered',
  lastPullAgeSeconds: 10,
  watcherReadable: true,
}
const cause = (facts: Partial<BoardCanaryFacts>) => classifyCanaryTarget({ ...quiet, ...facts })

test('each cause is returned for its fact set', () => {
  expect(cause({ presenceRow: false })).toEqual({ reached: false, cause: 'no-presence-row' })
  expect(cause({ relayEnabled: false })).toEqual({ reached: false, cause: 'relay-off' })
  expect(cause({ relayStatus: 'held' })).toEqual({ reached: false, cause: 'held-by-receiver' })
  expect(cause({ lastPullAgeSeconds: null })).toEqual({ reached: false, cause: 'no-watcher' })
  expect(cause({ lastPullAgeSeconds: 121 })).toEqual({ reached: false, cause: 'no-watcher' })
  expect(cause({ registryState: 'idle' })).toEqual({ reached: false, cause: 'idle' })
  expect(cause({ registryState: 'waiting' })).toEqual({ reached: false, cause: 'unknown' })
  expect(cause({})).toEqual({ reached: false, cause: 'unknown' })
  expect(cause({ local: false, registryState: null, relayEnabled: false })).toEqual({
    reached: false,
    cause: 'unknown',
  })
})

test('causes follow the stated order when several facts hold', () => {
  const all = { presenceRow: false, relayEnabled: false, relayStatus: 'held' as const }
  expect(cause(all)).toEqual({ reached: false, cause: 'no-presence-row' })
  expect(cause({ ...all, presenceRow: true })).toEqual({ reached: false, cause: 'relay-off' })
  expect(cause({ ...all, presenceRow: true, relayEnabled: true, registryState: 'idle' })).toEqual({
    reached: false,
    cause: 'held-by-receiver',
  })
  expect(cause({ registryState: 'idle', lastPullAgeSeconds: null })).toEqual({
    reached: false,
    cause: 'no-watcher',
  })
})

test('an acknowledged target is reached whatever else is true', () => {
  expect(
    cause({
      acknowledgedAfterSeconds: 42,
      presenceRow: false,
      relayEnabled: false,
      relayStatus: 'held',
      lastPullAgeSeconds: null,
      registryState: 'idle',
      local: false,
    }),
  ).toEqual({ reached: true, seconds: 42 })
})

test('only a hook emission of a canary-topic notice acknowledges', () => {
  for (const point of ['session-start', 'after-tool-call', 'stop'])
    expect(isCanaryAcknowledgement(point, ['platform', 'canary'])).toBe(true)
  expect(isCanaryAcknowledgement('socket-relay', ['canary'])).toBe(false)
  expect(isCanaryAcknowledgement('heartbeat-monitor', ['canary'])).toBe(false)
  expect(isCanaryAcknowledgement('stop', ['platform'])).toBe(false)
  expect(isCanaryAcknowledgement('stop', [])).toBe(false)
})

test('the summary counts reached targets and one cause each', () => {
  const summary = summarizeCanaryTargets([
    { session: 'a', machine: null, outcome: { reached: true, seconds: 30 } },
    { session: 'b', machine: null, outcome: { reached: true, seconds: 300 } },
    { session: 'c', machine: null, outcome: { reached: false, cause: 'idle' } },
  ])
  expect(summary).toEqual({
    targets: 3,
    reached: 2,
    reachedWithinPass: 1,
    byCause: {
      'no-presence-row': 0,
      'relay-off': 0,
      'held-by-receiver': 0,
      'no-watcher': 0,
      idle: 1,
      'awaiting-step': 0,
      unknown: 0,
    },
  })
})

test('a delivered receipt with no acknowledgement is awaiting-step with its age', () => {
  const delivered = { deliveredAgeSeconds: 90 }
  expect(cause(delivered)).toEqual({ reached: false, cause: 'awaiting-step', ageSeconds: 90 })
  // Delivery outranks the local diagnostics, which only explain a notice that never arrived.
  expect(cause({ ...delivered, relayEnabled: false, registryState: 'idle', local: false })).toEqual(
    {
      reached: false,
      cause: 'awaiting-step',
      ageSeconds: 90,
    },
  )
})

test('an acknowledgement beats a delivered receipt and no receipt stays unknown', () => {
  expect(cause({ acknowledgedAfterSeconds: 7, deliveredAgeSeconds: 90 })).toEqual({
    reached: true,
    seconds: 7,
  })
  expect(cause({ deliveredAgeSeconds: null })).toEqual({ reached: false, cause: 'unknown' })
})
