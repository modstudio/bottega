import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  git,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import type { Project } from '../project/projects.ts'
import { verifyMainCheckout } from './release-required.ts'

test('main-checkout landing ancestry separates missing objects from unrelated history', () => {
  const repository = gitRepository('release-required-main-checkout')
  const project = {
    name: 'fixture',
    path: repository,
    settings: { trunk: 'main' },
  } as Project
  try {
    const missing = '0000000000000000000000000000000000000000'
    expect(() => verifyMainCheckout(project, missing)).toThrow(
      /landing-commit check could not run[\s\S]*git fetch --all --prune/,
    )
    const main = git(repository, 'rev-parse', 'HEAD')
    git(repository, 'switch', '--orphan', 'other')
    writeFileSync(join(repository, 'other.txt'), 'other\n')
    git(repository, 'add', 'other.txt')
    git(repository, 'commit', '-m', 'other')
    git(repository, 'branch', '-M', 'main')
    expect(() => verifyMainCheckout(project, main)).toThrow(
      `registered main checkout does not contain landing commit ${main}`,
    )
  } finally {
    removeGitRepository(repository)
  }
})
