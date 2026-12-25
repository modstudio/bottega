import { describe, expect, test } from 'bun:test'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'
import { gatherHeartbeatRequirementInput } from './heartbeat-requirement-adapter.ts'
import { heartbeatRequirementDecision } from './heartbeat-requirement-decision.ts'

const decide = (overrides: Partial<Parameters<typeof heartbeatRequirementDecision>[0]> = {}) =>
  heartbeatRequirementDecision({
    sessionId: 'session-a',
    armed: false,
    point: 'dispatch',
    liveWork: false,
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

  test('refuses an unarmed dispatch with the observed session and arm command', () => {
    expect(decide()).toEqual({
      kind: 'refuse',
      message:
        'no heartbeat is armed for session session-a\n' +
        'refusal: session.heartbeat-unarmed\n' +
        'cleared by: Arm under Monitor: heartbeat session-a\n' +
        `cleared by: ${overrideRemedy('session.heartbeat-unarmed').text}`,
    })
  })

  // Class guard: an admission on a proof that expires by age. A new input field
  // fails the key list, and only a live observation belongs in it.
  test('admits a dispatch with no live watcher on nothing gathered at runtime', () => {
    const priorProcessList = process.env.BOTTEGA_HEARTBEAT_PROCESS_LIST
    process.env.BOTTEGA_HEARTBEAT_PROCESS_LIST = ''
    try {
      for (const liveWork of [false, true]) {
        const input = gatherHeartbeatRequirementInput('session-a', 'dispatch', liveWork)
        expect(Object.keys(input).sort()).toEqual([
          'armCommand',
          'armed',
          'liveWork',
          'point',
          'sessionId',
        ])
        expect(heartbeatRequirementDecision(input).kind).toBe('refuse')
      }
    } finally {
      if (priorProcessList === undefined) delete process.env.BOTTEGA_HEARTBEAT_PROCESS_LIST
      else process.env.BOTTEGA_HEARTBEAT_PROCESS_LIST = priorProcessList
    }
  })

  test('close-out refuses only while work is live', () => {
    expect(decide({ point: 'close-out', liveWork: true }).kind).toBe('refuse')
    expect(decide({ point: 'close-out', liveWork: false })).toEqual({ kind: 'allow' })
  })
})
