import { expect, test } from 'bun:test'
import { renderClaudeSigninDoctor } from './claude-signin-doctor.ts'

test('doctor reports the default-off state without a failure', () => {
  expect(
    renderClaudeSigninDoctor({
      enabled: false,
      installation: null,
      signIn: 'none',
      loginEnds: null,
    }),
  ).toEqual({ lines: ['claude sign-in off'], failed: false })
})

test('doctor reports an installed wrapper and the stored login expiry', () => {
  expect(
    renderClaudeSigninDoctor({
      enabled: true,
      installation: 'installed',
      signIn: 'login',
      loginEnds: '2027-01-02',
    }),
  ).toEqual({
    lines: ['claude sign-in on · installed · would use login (ends 2027-01-02)'],
    failed: false,
  })
})

test('doctor reports token fallback for a drifted wrapper with the setup remedy', () => {
  expect(
    renderClaudeSigninDoctor({
      enabled: true,
      installation: 'drifted',
      signIn: 'token',
      loginEnds: null,
    }),
  ).toEqual({
    lines: ['claude sign-in on · drifted · would use token', '  bottega machine setup apply'],
    failed: true,
  })
})

test('doctor reports a missing wrapper and token with both remedies', () => {
  expect(
    renderClaudeSigninDoctor({
      enabled: true,
      installation: 'missing',
      signIn: 'none',
      loginEnds: null,
    }),
  ).toEqual({
    lines: [
      'claude sign-in on · missing · would use none',
      '  bottega machine setup apply',
      '  bottega credential set anthropic/oauth-token --account',
    ],
    failed: true,
  })
})
