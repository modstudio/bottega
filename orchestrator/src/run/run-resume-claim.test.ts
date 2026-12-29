import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  git,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import { resumeTreePlan } from './resume-tree.ts'
import { prepareResumeBranchIfNeeded } from './run-resume-claim.ts'

test.each(['advance', 'moved', 'checked out'] as const)(
  'resume branch preparation handles a branch that is ready to %s',
  (scenario) => {
    const repository = gitRepository('resume-prepare')
    const branch = 'DEV-3073-prepare'
    try {
      const oldTip = git(repository, 'rev-parse', 'HEAD')
      git(repository, 'branch', branch, oldTip)
      git(repository, 'commit', '--allow-empty', '-qm', 'pushed')
      const pushedTip = git(repository, 'rev-parse', 'HEAD')
      const plan = resumeTreePlan({
        rootId: 'run',
        branch,
        branchTip: oldTip,
        retainedTip: null,
        recordedTip: null,
        pushed: { source: 'fresh', tip: pushedTip },
        pushedRelation: 'pushed-ahead',
        pushedNewer: false,
        recordedTreeMatches: false,
        hasCreate: false,
        retryCommand: `${PLATFORM_SLUG} tree open run`,
      })
      if (plan.action !== 'recreate-on-branch') throw new Error('expected to recreate the branch')
      if (scenario === 'checked out') git(repository, 'checkout', branch)
      if (scenario === 'moved') {
        git(repository, 'commit', '--allow-empty', '-qm', 'another writer')
        git(repository, 'branch', '-f', branch, 'HEAD')
      }
      const before = git(repository, 'rev-parse', branch)
      if (scenario === 'advance') {
        prepareResumeBranchIfNeeded(repository, plan)
        expect(git(repository, 'rev-parse', branch)).toBe(pushedTip)
      } else {
        expect(() => prepareResumeBranchIfNeeded(repository, plan)).toThrow()
        expect(git(repository, 'rev-parse', branch)).toBe(before)
      }
    } finally {
      removeGitRepository(repository)
    }
  },
)
