import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { machine } from '../../test/fixtures/setup-engine.ts'
import { resolveWorktreeLifecycle } from '../worktree/worktree-lifecycle.ts'
import { proposeSetup } from './setup-engine.ts'
import { applyGitHubSignIn } from './setup-gh-sign-in.ts'
import type { SetupCommandResult, SetupCommandRunner } from './setup-mcp.ts'
import {
  planSetupActions,
  recommendedAnswers,
  setupActionPrerequisiteKinds,
} from './setup-planner.ts'

const result = (exitCode: number): SetupCommandResult => ({
  exitCode,
  stdout: '',
  stderr: '',
  timedOut: false,
  error: null,
})

test('a resolved token plans sign-in only while gh is signed out', () => {
  const signedOut = { ...machine, gh: { ...machine.gh, loggedIn: false } }
  expect(setupActionPrerequisiteKinds('gh-sign-in')).toEqual(['migrate-environment'])

  const plan = proposeSetup(resolveWorktreeLifecycle, signedOut, [], [], [], [], [], [], [], true)
  const kinds = planSetupActions(plan, recommendedAnswers(plan)).map(({ kind }) => kind)
  expect(kinds).toContain('gh-sign-in')
  expect(kinds.indexOf('migrate-environment')).toBeLessThan(kinds.indexOf('gh-sign-in'))
  expect(
    planSetupActions({ ...plan, githubTokenResolved: false }, recommendedAnswers(plan)).map(
      ({ kind }) => kind,
    ),
  ).not.toContain('gh-sign-in')
  const notice = plan.notices.find(({ message }) => message === 'gh is signed out')
  expect(notice?.fix).toContain('gh auth login --hostname github.com')
  expect(notice?.fix).toContain(`${PLATFORM_SLUG} machine config secret set github-token`)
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

test('a rejected token refuses by name and logs out the partial sign-in', async () => {
  const token = 'fixture-rejected-token-2707'
  const commands: string[][] = []
  const command: SetupCommandRunner = (argv) => {
    commands.push(argv)
    return result(argv.includes('status') ? 1 : 0)
  }
  let refusal = ''
  try {
    await applyGitHubSignIn({ bin: '/bin/gh' }, command, async (name, argv) => {
      expect(name).toBe('github-token')
      expect(argv).not.toContain(token)
      return { exitCode: 1, stdout: '', stderr: '[secret] rejected' }
    })
  } catch (error) {
    refusal = error instanceof Error ? error.message : String(error)
  }

  expect(refusal).toContain('github-token was rejected')
  expect(refusal).toContain(`${PLATFORM_SLUG} machine config secret set github-token`)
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
    return result(argv.includes('status') ? 1 : 0)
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
