import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { RecordProject } from '../../../shared/record-project-contract.ts'
import {
  clonedLandingBranch,
  hostedProjectAddInput,
  missingCheckoutMessage,
  registerCheckedOutHostedProjects,
  switchCloneToLandingBranch,
} from './project-checkout-adoption.ts'

const hostedProject: RecordProject = {
  id: 'project-alpha',
  spaceId: 'space-a',
  spaceName: 'Space A',
  name: 'alpha',
  keyPrefixes: [],
  stack: 'hosted-stack',
  managedContext: true,
  landingBranch: 'main',
  color: null,
  colorDark: null,
  retiredAt: null,
  canon: false,
  settings: { trunk: 'main' },
}

test('registers with the hosted canon and stack', () => {
  expect(hostedProjectAddInput(hostedProject, '/projects/alpha')).toMatchObject({
    name: 'alpha',
    path: '/projects/alpha',
    canon: false,
    stack: 'hosted-stack',
    settings: { trunk: 'main' },
    selectedSpace: 'space-a',
  })
})

test('the missing-checkout remedy names a portable placeholder, not the missing directory', () => {
  const message = missingCheckoutMessage({
    name: 'alpha',
    space: 'team-space',
    path: '/projects/alpha',
  })
  expect(message).toContain(`${PLATFORM_SLUG} project add <path> --name alpha`)
  expect(message).not.toContain(`${PLATFORM_SLUG} project add /projects/alpha`)
})

test('sign-in explains that machine initialization registers checkouts when no space is pinned', async () => {
  await expect(
    registerCheckedOutHostedProjects({
      readPinnedIdentity: () => null,
      readCloneRoot: () => '/projects',
    }),
  ).resolves.toEqual([
    {
      status: 'missing',
      message: `projects checked out under /projects are registered once this machine is initialized: ${PLATFORM_SLUG} machine config machine init --space <slug>`,
    },
  ])
})

const cloneRoots: string[] = []
afterAll(() => {
  for (const root of cloneRoots) rmSync(root, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync([
    'git',
    '-C',
    cwd,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.test',
    ...args,
  ])
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  return result.stdout.toString().trim()
}

function cloneWithDefaultMaster(): string {
  const root = mkdtempSync(join(tmpdir(), 'clone-landing-'))
  cloneRoots.push(root)
  const origin = join(root, 'origin')
  Bun.spawnSync(['git', 'init', '-q', '-b', 'master', origin])
  git(origin, 'commit', '-q', '--allow-empty', '-m', 'first')
  git(origin, 'branch', 'develop')
  const clone = join(root, 'clone')
  Bun.spawnSync(['git', 'clone', '-q', origin, clone])
  return clone
}

test('a fresh clone is switched to the declared landing branch before adoption', () => {
  const clone = cloneWithDefaultMaster()
  expect(git(clone, 'symbolic-ref', '--short', 'HEAD')).toBe('master')
  switchCloneToLandingBranch(clone, 'develop')
  expect(git(clone, 'symbolic-ref', '--short', 'HEAD')).toBe('develop')
})

test('a git failure without an error line is unreadable, not a missing branch', () => {
  const missingPath = join(tmpdir(), 'clone-landing-absent-path')
  let message = ''
  try {
    switchCloneToLandingBranch(missingPath, 'develop')
  } catch (error) {
    message = error instanceof Error ? error.message : String(error)
  }
  expect(message).toContain('project.clone-landing-branch-unreadable')
  expect(message).toContain(`git -C ${missingPath} branch --all`)
  expect(message).not.toContain('is not in the clone')
})

test('a missing landing branch is refused naming the branch and the clone path', () => {
  const clone = cloneWithDefaultMaster()
  expect(() => switchCloneToLandingBranch(clone, 'nowhere')).toThrow(
    `landing branch nowhere is not in the clone at ${clone}`,
  )
  expect(() => switchCloneToLandingBranch(clone, 'nowhere')).toThrow(
    'from a machine that holds the project, then retry setup here',
  )
})

test('the clone landing branch is the declared trunk, else the landing branch, else none', () => {
  expect(
    clonedLandingBranch({
      ...hostedProject,
      settings: { trunk: ' develop ' },
      landingBranch: 'main',
    }),
  ).toBe('develop')
  expect(clonedLandingBranch({ ...hostedProject, settings: {}, landingBranch: 'main' })).toBe(
    'main',
  )
  expect(clonedLandingBranch({ ...hostedProject, settings: {}, landingBranch: null })).toBeNull()
})
