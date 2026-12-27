import { describe, expect, test } from 'bun:test'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'
import { heartbeatRequirementDecision } from './heartbeat-requirement-decision.ts'

const decide = (overrides: Partial<Parameters<typeof heartbeatRequirementDecision>[0]> = {}) =>
  heartbeatRequirementDecision({
    sessionId: 'session-a',
    armed: false,
    liveWork: true,
    armCommand: 'Arm under Monitor: heartbeat session-a',
    ...overrides,
  })

describe('session heartbeat requirement', () => {
  test.each([
    ['without a session id', { sessionId: null }],
    ['for a synthetic operator session', { sessionId: 'operator:machine-id' }],
    ['when armed', { armed: true }],
    ['when observation is unknowable', { armed: null }],
  ] as const)('allows %s', (_label, overrides) => {
    expect(decide(overrides)).toEqual({ kind: 'allow' })
  })

  test('refuses unarmed live close-out with the observed session and arm command', () => {
    expect(decide()).toEqual({
      kind: 'refuse',
      message:
        'no heartbeat is armed for session session-a\n' +
        'refusal: session.heartbeat-unarmed\n' +
        'cleared by: Arm under Monitor: heartbeat session-a\n' +
        `cleared by: ${overrideRemedy('session.heartbeat-unarmed').text}`,
    })
  })

  test('close-out refuses only while work is live', () => {
    expect(decide({ liveWork: true }).kind).toBe('refuse')
    expect(decide({ liveWork: false })).toEqual({ kind: 'allow' })
  })
})
