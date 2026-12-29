import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { getDoc } from '../../test/fixtures/doc-local-read.ts'
import { git } from '../../test/fixtures/offline-branch-landing.ts'
import { db } from '../database/db.ts'
import { setDoc } from '../doc/docs.ts'
import { canonMirrorPortFor, mirrorRepositoryCanon } from './canon-mirror.ts'
import { mirrorFixturePort, registerManagedMirror } from './canon-mirror-ownership.fixture.ts'
import type { CanonMirrorPullRequest } from './canon-mirror-port.ts'

const branch = 'DEV-1002-canon-mirror'
const pathIn = (repo: string) => join(repo, '.claude', 'worktrees', 'canon-mirror')

test('a push failure releases the checkout, then two passes publish to the same branch and pull request', async () => {
  const project = 'cm-detached-publication'
  const repo = mkdtempSync('/tmp/cm-publication-')
  const origin = mkdtempSync('/tmp/cm-origin-')
  const forge = canonMirrorPortFor({})
  let failPush = true
  let pr: CanonMirrorPullRequest | null = null
  const refreshed: number[] = []
  const leaseTips: (string | null)[] = []
  try {
    git(repo, 'init', '-b', 'main')
    git(repo, 'commit', '--allow-empty', '-m', 'Fixture base')
    git(origin, 'init', '--bare')
    git(repo, 'remote', 'add', 'origin', origin)
    await registerManagedMirror(repo, project)
    const port = mirrorFixturePort(repo, {
      remoteBranchTip: forge.remoteBranchTip,
      push: (path, namedBranch, expected) => {
        expect(git(path, 'branch', '--show-current')).toBe('')
        expect(git(repo, 'branch', '--list', branch)).toBe('')
        expect(
          db().query('SELECT branch,minted_branch FROM run WHERE worktree=?').get(path),
        ).toEqual({ branch: null, minted_branch: null })
        if (failPush) throw new Error('fixture push refused')
        leaseTips.push(expected)
        forge.push(path, namedBranch, expected)
      },
      pullRequest: () => pr,
      openPullRequest: (path, namedBranch) => {
        expect(namedBranch).toBe(branch)
        pr = {
          number: 7,
          url: 'https://example.test/pull/7',
          headSha: git(path, 'rev-parse', 'HEAD'),
          headRef: namedBranch,
          baseRef: 'main',
          checks: 'pending',
        }
        return pr
      },
      refreshPullRequest: (path, namedBranch, number) => {
        expect(namedBranch).toBe(branch)
        refreshed.push(number)
        pr = { ...pr!, headSha: git(path, 'rev-parse', 'HEAD') }
        return pr
      },
    })
    const mirror = () =>
      mirrorRepositoryCanon({ project, dryRun: false, port, noteFailure: async () => {} })
    const failed = (await mirror())[0]
    expect(failed?.failed).toBe(true)
    expect(failed?.text).toContain('fixture push refused')
    expect(failed?.text).toContain('the next run rebuilds it from the store')
    expect(existsSync(pathIn(repo))).toBe(false)

    failPush = false
    expect((await mirror())[0]?.text).toContain('PR opened')
    expect(existsSync(pathIn(repo))).toBe(false)
    const first = git(origin, 'rev-parse', `refs/heads/${branch}`)
    await setDoc({
      scope: 'canon',
      subject: project,
      slug: 'AGENTS.md',
      title: 'AGENTS.md',
      body: 'Updated managed context.\n',
      reason: 'Edit the mirror fixture.',
      expectedRevision: getDoc('canon', project, 'AGENTS.md')!.revision!,
    })
    expect((await mirror())[0]?.text).toContain('PR updated')
    expect(refreshed).toEqual([7])
    expect(leaseTips).toEqual([null, first])
    expect(git(origin, 'rev-parse', `refs/heads/${branch}`)).not.toBe(first)
    expect(git(repo, 'branch', '--list', branch)).toBe('')
    expect(existsSync(pathIn(repo))).toBe(false)
  } finally {
    rmSync(repo, { recursive: true, force: true })
    rmSync(origin, { recursive: true, force: true })
  }
})
