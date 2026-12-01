import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { machine } from '../../test/fixtures/setup-engine.ts'
import { resolveWorktreeLifecycle } from '../worktree/worktree-lifecycle.ts'
import { proposeSetup } from './setup-engine.ts'
import { planSetupActions, recommendedAnswers, type SetupCloneCandidate } from './setup-planner.ts'

const hostedCloneProject = (
  repository: string | null,
  existingTarget = false,
): SetupCloneCandidate => ({
  spaceName: 'team',
  name: 'hosted',
  repository,
  path: '/projects/hosted',
  existingTarget,
})

test('plans one hosted clone and reports a missing repository with its remedy', () => {
  const withRepository = proposeSetup(
    resolveWorktreeLifecycle,
    machine,
    [],
    [],
    [],
    [],
    [],
    [],
    [],
    { state: 'not-set' },
    [hostedCloneProject('acme/hosted')],
  )
  expect(
    planSetupActions(withRepository, recommendedAnswers(withRepository)).filter(
      ({ kind }) => kind === 'clone-project',
    ),
  ).toEqual([
    {
      kind: 'clone-project',
      bin: '/bin/gh',
      project: hostedCloneProject('acme/hosted'),
      path: '/projects/hosted',
    },
  ])

  const withoutRepository = proposeSetup(
    resolveWorktreeLifecycle,
    machine,
    [],
    [],
    [],
    [],
    [],
    [],
    [],
    { state: 'not-set' },
    [hostedCloneProject(null)],
  )
  expect(
    planSetupActions(withoutRepository, recommendedAnswers(withoutRepository)),
  ).not.toContainEqual(expect.objectContaining({ kind: 'clone-project' }))
  expect(withoutRepository.notices).toContainEqual(
    expect.objectContaining({
      message: expect.stringContaining('hosted is in space team but not checked out'),
      fix: `${PLATFORM_SLUG} project set hosted --settings '{"repository":"<owner>/<name>"}'`,
    }),
  )
})

test('does not plan clones for an existing target or without gh sign-in', () => {
  const existing = proposeSetup(
    resolveWorktreeLifecycle,
    machine,
    [],
    [],
    [],
    [],
    [],
    [],
    [],
    { state: 'not-set' },
    [hostedCloneProject('acme/hosted', true)],
  )
  expect(existing.cloneProjects).toEqual([])

  const signedOut = proposeSetup(
    resolveWorktreeLifecycle,
    { ...machine, gh: { ...machine.gh, loggedIn: false } },
    [],
    [],
    [],
    [],
    [],
    [],
    [],
    { state: 'not-set' },
    [hostedCloneProject('acme/hosted')],
  )
  expect(signedOut.cloneProjects).toEqual([])
  expect(signedOut.notices).toContainEqual(
    expect.objectContaining({ message: 'hosted cannot be cloned until gh is signed in' }),
  )
})
