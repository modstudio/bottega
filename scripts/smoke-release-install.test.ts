import { expect, test } from 'bun:test'
import { PLATFORM_NAME, PLATFORM_SLUG } from '../shared/brand.ts'
import {
  harnessInstallerInvocationCounts,
  releaseCheckProofFailure,
  releaseCheckReachedVersionComparison,
  releaseDoctorReportsAcpReady,
  releaseDownloadsReachedCurl,
  releaseInstallEnvironment,
  renderedHookCommand,
} from './smoke-release-install.ts'

test('release check proof requires the version comparison without a package read failure', () => {
  expect(releaseCheckReachedVersionComparison('reported version 0.5.24 matches release tag')).toBe(
    true,
  )
  expect(
    releaseCheckReachedVersionComparison(
      'cannot read the reported version from /install/package.json',
    ),
  ).toBe(false)
  expect(releaseCheckReachedVersionComparison('release check failed later')).toBe(false)
})

test('release check proof ignores exit status after reaching the version comparison', () => {
  expect(
    releaseCheckProofFailure({
      exitCode: 1,
      output: 'reported version 0.5.24 does not match release tag v0.5.23',
    }),
  ).toBeNull()

  expect(
    releaseCheckProofFailure({
      exitCode: 70,
      output: 'cannot read the reported version from /install/package.json',
    }),
  ).toBe(
    'release check did not reach the reported-version comparison from the repository root (exit 70): cannot read the reported version from /install/package.json',
  )
})

test('release doctor requires every ACP line to report ready', () => {
  expect(releaseDoctorReportsAcpReady('acp codex ready')).toBe(true)
  expect(releaseDoctorReportsAcpReady('sandbox runtime available')).toBe(false)
  expect(
    releaseDoctorReportsAcpReady(
      'acp codex informational — the SDK @agentclientprotocol/sdk is not installed',
    ),
  ).toBe(false)
  expect(
    releaseDoctorReportsAcpReady('acp codex ready\nacp grok informational — grok is missing'),
  ).toBe(false)
})

test('release install environment drops inherited product and harness overrides', () => {
  const env = releaseInstallEnvironment(
    {
      BOTTEGA_ORCHESTRATOR_DB: '/live/orchestrator.db',
      BOTTEGA_HOME: '/live/home',
      CLAUDE_CODE_SESSION_ID: 'live-session',
      UNRELATED: 'preserved',
    },
    {
      home: '/proof/home',
      state: '/proof/state',
      bin: '/proof/bin',
      stub: '/proof/stub',
      mirror: '/proof/mirror',
    },
  )

  expect(env).not.toHaveProperty('BOTTEGA_ORCHESTRATOR_DB')
  expect(env).not.toHaveProperty('BOTTEGA_HOME')
  expect(env).not.toHaveProperty('CLAUDE_CODE_SESSION_ID')
  expect(env.UNRELATED).toBe('preserved')
  expect(env.HOME).toBe('/proof/home')
  expect(env.BOTTEGA_STATE_HOME).toBe('/proof/state')
  expect(env.BOTTEGA_INSTALL_DIR).toBe('/proof/bin')
  expect(env.BOTTEGA_DOWNLOAD_BASE_URL).toBe('file:///proof/mirror')
  expect(env.CODEX_HOME).toBe('/proof/home/.codex')
  expect(env.PATH).toBe(
    '/proof/stub:/proof/home/.grok/bin:/proof/bin:/usr/bin:/bin:/usr/sbin:/sbin',
  )
})

test('release proof log decisions distinguish installers from forwarded downloads', () => {
  const archive = `${PLATFORM_NAME}-0.5.8-darwin-arm64.tar.gz`
  const curlLog = [
    '-fsSL file:///proof/mirror/download/v0.5.8/SHA256SUMS -o /tmp/proof/SHA256SUMS',
    `-fsSL file:///proof/mirror/download/v0.5.8/${archive} -o /tmp/proof/archive`,
    '-fsSL https://x.ai/cli/install.sh',
  ].join('\n')
  expect(harnessInstallerInvocationCounts('install --cask codex\n', curlLog)).toEqual({
    brewCodex: 1,
    curlGrok: 1,
  })
  expect(
    releaseDownloadsReachedCurl(curlLog, 'file:///proof/mirror/download/v0.5.8', archive),
  ).toBe(true)
  expect(
    releaseDownloadsReachedCurl(
      '-fsSL https://x.ai/cli/install.sh\n',
      'file:///proof/mirror/download/v0.5.8',
      archive,
    ),
  ).toBe(false)
})

test('release proof selects the product hook command rendered by setup apply', () => {
  const command = `BOTTEGA_BIN='/proof/bin/${PLATFORM_SLUG}' python3 '/proof/runtime/orchestrator/hooks/test-substance-guard.py'`
  expect(
    renderedHookCommand(
      {
        hooks: {
          PreToolUse: [
            {
              matcher: 'Write|Edit|MultiEdit',
              hooks: [{ type: 'command', command }],
            },
          ],
        },
      },
      'test-substance-guard.py',
    ),
  ).toBe(command)
  expect(renderedHookCommand({ hooks: {} }, 'test-substance-guard.py')).toBeNull()
})
