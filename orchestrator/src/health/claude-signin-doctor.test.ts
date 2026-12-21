import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { renderClaudeSigninDoctor } from './claude-signin-doctor.ts'

test('doctor reports the default-off state without a failure', () => {
  expect(
    renderClaudeSigninDoctor({
      enabled: false,
      installation: null,
      token: null,
      tokenResolved: null,
      signIn: 'none',
      loginEnds: null,
      probeError: null,
    }),
  ).toEqual({ lines: ['claude sign-in off'], failed: false })
})

test('doctor reports an installed wrapper and the stored login expiry', () => {
  expect(
    renderClaudeSigninDoctor({
      enabled: true,
      installation: 'installed',
      token: null,
      tokenResolved: null,
      signIn: 'login',
      loginEnds: '2027-01-02',
      probeError: null,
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
      token: null,
      tokenResolved: null,
      signIn: 'token',
      loginEnds: null,
      probeError: null,
    }),
  ).toEqual({
    lines: [
      'claude sign-in on · drifted · would use token',
      `  ${PLATFORM_SLUG} machine setup apply`,
    ],
    failed: true,
  })
})

test('doctor reports a missing wrapper and token with both remedies', () => {
  expect(
    renderClaudeSigninDoctor({
      enabled: true,
      installation: 'missing',
      token: null,
      tokenResolved: null,
      signIn: 'none',
      loginEnds: null,
      probeError: null,
    }),
  ).toEqual({
    lines: [
      'claude sign-in on · missing · would use none',
      `  ${PLATFORM_SLUG} machine setup apply`,
      `  ${PLATFORM_SLUG} config set claude-code/oauth/token --account --reach all --type token`,
    ],
    failed: true,
  })
})

test('doctor reports an unknown token state when the credential probe failed', () => {
  expect(
    renderClaudeSigninDoctor({
      enabled: true,
      installation: 'installed',
      token: null,
      tokenResolved: null,
      signIn: 'none',
      loginEnds: null,
      probeError: 'record service unavailable',
    }),
  ).toEqual({
    lines: [
      'claude sign-in on · installed · would use unknown (could not check the token: record service unavailable)',
      `  ${PLATFORM_SLUG} machine setup apply`,
    ],
    failed: true,
  })
})

test('doctor reports a named token without deferring to login mode', () => {
  expect(
    renderClaudeSigninDoctor({
      enabled: true,
      installation: 'installed',
      token: 'personal',
      tokenResolved: true,
      signIn: 'none',
      loginEnds: null,
      probeError: null,
    }),
  ).toEqual({ lines: ['claude token personal · resolved'], failed: false })

  expect(
    renderClaudeSigninDoctor({
      enabled: true,
      installation: 'drifted',
      token: 'personal',
      tokenResolved: false,
      signIn: 'none',
      loginEnds: null,
      probeError: null,
    }),
  ).toEqual({
    lines: [
      'claude token personal · missing',
      `  ${PLATFORM_SLUG} machine setup apply`,
      `  ${PLATFORM_SLUG} config set claude-code/personal/token --account --reach all --type token`,
    ],
    failed: true,
  })

  expect(
    renderClaudeSigninDoctor({
      enabled: true,
      installation: 'installed',
      token: 'personal',
      tokenResolved: false,
      signIn: 'none',
      loginEnds: null,
      probeError: 'record service unavailable',
    }),
  ).toEqual({
    lines: [
      'claude token personal · unchecked',
      `  could not check: record service unavailable; retry ${PLATFORM_SLUG} machine doctor`,
    ],
    failed: true,
  })
})
