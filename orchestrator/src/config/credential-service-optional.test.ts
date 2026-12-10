import { expect, test } from 'bun:test'
import { ConfigClientError } from '../../../shared/config-client.ts'
import { optionalCredentialResolutionDecision } from './credential-service.ts'

test('optional credential resolution distinguishes absence, values, and failures', () => {
  expect(
    optionalCredentialResolutionDecision({
      kind: 'result',
      result: { kind: 'refused', refusal: 'missing' },
    }),
  ).toEqual({ state: 'absent' })
  expect(
    optionalCredentialResolutionDecision({
      kind: 'result',
      result: {
        kind: 'resolved',
        value: 'fixture-value',
        reason: 'default-order',
        credential: {} as never,
        row: {} as never,
        ownerSpaceId: 'space-a',
      },
    }),
  ).toEqual({ state: 'resolved', value: 'fixture-value' })
  expect(
    optionalCredentialResolutionDecision({
      kind: 'error',
      error: new ConfigClientError('not-configured', '/v1/config'),
    }),
  ).toEqual({ state: 'absent' })
  for (const error of [
    new ConfigClientError('response', '/v1/config', 503),
    new Error('open failed'),
  ])
    expect(() => optionalCredentialResolutionDecision({ kind: 'error', error })).toThrow(error)
})
