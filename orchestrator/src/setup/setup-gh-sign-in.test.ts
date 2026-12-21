import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { ConfigClientError } from '../../../shared/config-client.ts'
import { machine } from '../../test/fixtures/setup-engine.ts'
import { configStoreFixture } from '../config-store/service.fixture.ts'
import { resolveWorktreeLifecycle } from '../worktree/worktree-lifecycle.ts'
import { proposeSetup } from './setup-engine.ts'
import {
  applyGitHubSignIn,
  classifyGitHubAuthStatus,
  probeGitHubToken,
} from './setup-gh-sign-in.ts'
import type { SetupCommandResult, SetupCommandRunner } from './setup-mcp.ts'
import {
  planSetupActions,
  recommendedAnswers,
  setupActionPrerequisiteKinds,
} from './setup-planner.ts'

const result = (
  exitCode: number | null,
  overrides: Partial<SetupCommandResult> = {},
): SetupCommandResult => ({
  exitCode,
  stdout: '',
  stderr: '',
  timedOut: false,
  error: null,
  ...overrides,
})

const signedOut = (): SetupCommandResult =>
  result(1, {
    stderr: 'You are not logged into any GitHub hosts. To log in, run: gh auth login',
  })

test('a resolved token plans sign-in only while gh is signed out', () => {
  const signedOut = { ...machine, gh: { ...machine.gh, loggedIn: false } }
  expect(setupActionPrerequisiteKinds('gh-sign-in')).toEqual(['migrate-environment'])

  const plan = proposeSetup(resolveWorktreeLifecycle, signedOut, [], [], [], [], [], [], [], {
    state: 'resolved',
  })
  const kinds = planSetupActions(plan, recommendedAnswers(plan)).map(({ kind }) => kind)
  expect(kinds).toContain('gh-sign-in')
  expect(kinds.indexOf('migrate-environment')).toBeLessThan(kinds.indexOf('gh-sign-in'))
  expect(
    planSetupActions(
      { ...plan, githubTokenProbe: { state: 'not-set' } },
      recommendedAnswers(plan),
    ).map(({ kind }) => kind),
  ).not.toContain('gh-sign-in')
  const notice = plan.notices.find(({ message }) => message === 'gh is signed out')
  expect(notice?.fix).toContain('gh auth login --hostname github.com')
  expect(notice?.fix).toContain(
    `${PLATFORM_SLUG} config set github/token --account --reach all --type token`,
  )
  expect(notice?.fix).toContain('github/<owner>/token')
})

test('token probe distinguishes resolved, not-set, and unreadable secrets', async () => {
  const token = 'fixture-probe-token-2707'
  const config = configStoreFixture()
  await config.store.setConfig({
    path: 'github/token',
    type: 'token',
    value: token,
    project: config.project,
    scope: 'shared',
  })
  await expect(
    probeGitHubToken(async (path) => (await config.store.getConfig(path, config.project)).value),
  ).resolves.toEqual({ state: 'resolved' })
  await expect(
    probeGitHubToken(
      async (path) => (await configStoreFixture().store.getConfig(path, config.project)).value,
    ),
  ).resolves.toEqual({ state: 'not-set' })
  const unreadable = await probeGitHubToken(async () => {
    throw new Error('credential could not be opened; cleared by: repair trust')
  })
  expect(unreadable).toMatchObject({ state: 'unreadable' })
  expect(unreadable.state === 'unreadable' ? unreadable.reason : '').toContain('cleared by:')
  expect(JSON.stringify(unreadable)).not.toContain(token)
})

test('token probe renders a classified credential failure with its machine-specific remedy', async () => {
  const unreadable = await probeGitHubToken(async () => {
    throw new ConfigClientError('response', '/v1/config/credentials/resolve', 422, {
      error: "this machine's key is revoked in the space",
      remedy: 'initialize and register a new machine key',
    })
  })

  expect(unreadable).toEqual({
    state: 'unreadable',
    reason:
      "this machine's key is revoked in the space\nrefusal: record.config-client-refused\ncleared by: initialize and register a new machine key",
  })
})

test('an unreadable token gives the signed-out notice its resolution remedy', () => {
  const signedOutMachine = { ...machine, gh: { ...machine.gh, loggedIn: false } }
  const reason = 'github/token could not be opened\ncleared by: repair trust'
  const plan = proposeSetup(
    resolveWorktreeLifecycle,
    signedOutMachine,
    [],
    [],
    [],
    [],
    [],
    [],
    [],
    { state: 'unreadable', reason },
  )

  expect(plan.notices.find(({ message }) => message === 'gh is signed out')?.fix).toBe(reason)
  expect(planSetupActions(plan, recommendedAnswers(plan)).map(({ kind }) => kind)).not.toContain(
    'gh-sign-in',
  )
})

test('apply re-checks auth, skips a new sign-in, and never logs it out', async () => {
  const commands: string[][] = []
  let secretRuns = 0
  const command: SetupCommandRunner = (argv) => {
    commands.push(argv)
    return result(0)
  }
  const applied = await applyGitHubSignIn({ bin: '/bin/gh' }, command, async () => {
    secretRuns += 1
    return { exitCode: 0, stdout: '', stderr: '' }
  })

  expect(applied).toEqual({
    status: 'unchanged',
    message: 'gh is already signed in; skipped gh sign-in',
  })
  expect(commands).toEqual([['/bin/gh', 'auth', 'status', '--hostname', 'github.com']])
  expect(secretRuns).toBe(0)
})

test('classifies signed-in, signed-out, and unknown auth status results', () => {
  expect(classifyGitHubAuthStatus(result(0))).toBe('signed-in')
  expect(classifyGitHubAuthStatus(signedOut())).toBe('signed-out')
  expect(classifyGitHubAuthStatus(result(1, { stderr: 'network unavailable' }))).toBe('unknown')
})

test('a failed logout after token rejection reports that gh may retain the sign-in', async () => {
  const command: SetupCommandRunner = (argv) => {
    if (argv.includes('status')) return signedOut()
    return result(null, { timedOut: true })
  }

  await expect(
    applyGitHubSignIn({ bin: '/bin/gh' }, command, async () => ({
      exitCode: 1,
      stdout: '',
      stderr: '[secret] rejected',
    })),
  ).rejects.toThrow(
    '; gh auth logout --hostname github.com also failed (timed out), so gh may still hold the rejected sign-in',
  )
})

test('a timed-out status check refuses without login or logout and names the reason', async () => {
  const commands: string[][] = []
  let secretRuns = 0
  const command: SetupCommandRunner = (argv) => {
    commands.push(argv)
    return result(null, { timedOut: true })
  }

  await expect(
    applyGitHubSignIn({ bin: '/bin/gh' }, command, async () => {
      secretRuns += 1
      return { exitCode: 0, stdout: '', stderr: '' }
    }),
  ).rejects.toThrow(
    `gh sign-in state could not be established: timed out; run gh auth status --hostname github.com to inspect it, then re-run ${PLATFORM_SLUG} machine setup apply`,
  )
  expect(commands).toEqual([['/bin/gh', 'auth', 'status', '--hostname', 'github.com']])
  expect(secretRuns).toBe(0)
})

test('an unrecognized status failure refuses without login or logout', async () => {
  const commands: string[][] = []
  let secretRuns = 0
  const command: SetupCommandRunner = (argv) => {
    commands.push(argv)
    return result(1, { stderr: 'network unavailable' })
  }

  await expect(
    applyGitHubSignIn({ bin: '/bin/gh' }, command, async () => {
      secretRuns += 1
      return { exitCode: 0, stdout: '', stderr: '' }
    }),
  ).rejects.toThrow(
    `gh sign-in state could not be established: exit code 1; run gh auth status --hostname github.com to inspect it, then re-run ${PLATFORM_SLUG} machine setup apply`,
  )
  expect(commands).toEqual([['/bin/gh', 'auth', 'status', '--hostname', 'github.com']])
  expect(secretRuns).toBe(0)
})

test('a rejected token refuses by name and logs out the partial sign-in', async () => {
  const token = 'fixture-rejected-token-2707'
  const commands: string[][] = []
  const command: SetupCommandRunner = (argv) => {
    commands.push(argv)
    return argv.includes('status') ? signedOut() : result(0)
  }
  let refusal = ''
  try {
    await applyGitHubSignIn({ bin: '/bin/gh' }, command, async (name, argv) => {
      expect(name).toBe('github/token')
      expect(argv).not.toContain(token)
      return { exitCode: 1, stdout: '', stderr: '[secret] rejected' }
    })
  } catch (error) {
    refusal = error instanceof Error ? error.message : String(error)
  }

  expect(refusal).toContain('github/token was rejected')
  expect(refusal).toContain('[secret] rejected')
  expect(refusal).toContain(
    `${PLATFORM_SLUG} config set github/token --account --reach all --type token`,
  )
  expect(refusal).not.toContain(token)
  expect(commands).toEqual([
    ['/bin/gh', 'auth', 'status', '--hostname', 'github.com'],
    ['/bin/gh', 'auth', 'logout', '--hostname', 'github.com'],
  ])
})

test('successful apply signs in through stdin before configuring git', async () => {
  const events: string[] = []
  const command: SetupCommandRunner = (argv) => {
    events.push(argv.join(' '))
    return argv.includes('status') ? signedOut() : result(0)
  }
  await expect(
    applyGitHubSignIn({ bin: '/bin/gh' }, command, async (_name, argv) => {
      events.push(argv.join(' '))
      return { exitCode: 0, stdout: '', stderr: '' }
    }),
  ).resolves.toEqual({ status: 'applied', message: null })
  expect(events).toEqual([
    '/bin/gh auth status --hostname github.com',
    '/bin/gh auth login --hostname github.com --with-token',
    '/bin/gh auth setup-git',
  ])
})
