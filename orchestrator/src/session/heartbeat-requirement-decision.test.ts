import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { heartbeatRequirementDecision } from './heartbeat-requirement-decision.ts'

const FIFTEEN_MINUTES_MS = 15 * 60 * 1_000

const decide = (overrides: Partial<Parameters<typeof heartbeatRequirementDecision>[0]> = {}) =>
  heartbeatRequirementDecision({
    sessionId: 'session-a',
    armed: false,
    markerAgeMs: null,
    point: 'dispatch',
    liveWork: false,
    armCommand: 'Arm under Monitor: heartbeat session-a',
    delegatedWorker: false,
    ...overrides,
  })

describe('session heartbeat requirement', () => {
  test.each([
    ['without a session id', { sessionId: null }],
    ['for a synthetic operator session', { sessionId: 'operator:machine-id' }],
    ['for a delegated worker', { delegatedWorker: true }],
    ['when armed', { armed: true }],
    ['when observation is unknowable', { armed: null }],
  ] as const)('allows %s', (_label, overrides) => {
    expect(decide(overrides)).toEqual({ kind: 'allow' })
  })

  test('refuses an unarmed dispatch with the observed session and arm command', () => {
    expect(decide()).toEqual({
      kind: 'refuse',
      message:
        'no heartbeat is armed for session session-a\n' +
        'refusal: session.heartbeat-unarmed\n' +
        'cleared by: Arm under Monitor: heartbeat session-a\n' +
        `cleared by: rerun with ${PLATFORM_SLUG} --override session.heartbeat-unarmed --reason <why the refusal does not apply> before the command; add --ruling <question id> when the user confirmed it`,
    })
  })

  test('accepts a recent start marker and refuses it after fifteen minutes', () => {
    expect(decide({ markerAgeMs: FIFTEEN_MINUTES_MS })).toEqual({
      kind: 'allow',
      consumeStartMarker: true,
    })
    expect(decide({ markerAgeMs: FIFTEEN_MINUTES_MS + 1 }).kind).toBe('refuse')
  })

  test('close-out refuses only while work is live', () => {
    expect(decide({ point: 'close-out', liveWork: true }).kind).toBe('refuse')
    expect(decide({ point: 'close-out', liveWork: false })).toEqual({ kind: 'allow' })
    expect(decide({ point: 'close-out', liveWork: true, markerAgeMs: 1_000 })).toEqual({
      kind: 'allow',
    })
  })
})
