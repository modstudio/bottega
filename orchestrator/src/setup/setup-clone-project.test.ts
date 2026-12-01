import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { RecordProject } from '../../../shared/record-project-contract.ts'
import { machine } from '../../test/fixtures/setup-engine.ts'
import { resolveWorktreeLifecycle } from '../worktree/worktree-lifecycle.ts'
import { proposeSetup } from './setup-engine.ts'
import { planSetupActions, recommendedAnswers } from './setup-planner.ts'

const hostedCloneProject = (repository: string | null): RecordProject => ({
  id: 'project-hosted',
  spaceId: 'space-team',
  spaceName: 'Team',
  name: 'hosted',
  keyPrefixes: ['HOST'],
  stack: 'typescript',
  managedContext: false,
  repository,
  landingBranch: 'main',
  color: null,
  colorDark: null,
  retiredAt: null,
  settings: { repository, trunk: 'main' },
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
    '/projects',
    new Set(),
    'team',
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
    '/projects',
    new Set(),
    'team',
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
    [hostedCloneProject('acme/hosted')],
    '/projects',
    new Set(['hosted']),
    'team',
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
    '/projects',
    new Set(),
    'team',
  )
  expect(signedOut.cloneProjects).toEqual([])
  expect(signedOut.notices).toContainEqual(
    expect.objectContaining({ message: 'hosted cannot be cloned until gh is signed in' }),
  )
})
