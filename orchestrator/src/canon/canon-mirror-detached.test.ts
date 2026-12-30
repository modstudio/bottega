import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getDoc } from '../../test/fixtures/doc-local-read.ts'
import { git } from '../../test/fixtures/offline-branch-landing.ts'
import { db } from '../database/db.ts'
import { setDoc } from '../doc/docs.ts'
import { canonMirrorPortFor, mirrorRepositoryCanon } from './canon-mirror.ts'
import {
  mirrorFixturePort,
  mirrorRepository,
  registerManagedMirror,
} from './canon-mirror-ownership.fixture.ts'
import type { CanonMirrorPullRequest } from './canon-mirror-port.ts'

const branch = 'DEV-1002-canon-mirror'
const pathIn = (repo: string) => join(repo, '.claude', 'worktrees', 'canon-mirror')

test('the mirror publishes without running project commit or push hooks', async () => {
  const project = 'cm-detached-hooks'
  const repo = mirrorRepository(project)
  const origin = mkdtempSync('/tmp/cm-origin-')
  const forge = canonMirrorPortFor({})
  const hooksPath = join(repo, 'hooks')
  const hooks = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'pre-push']
  try {
    git(origin, 'init', '--bare')
    git(repo, 'remote', 'add', 'origin', origin)
    mkdirSync(hooksPath)
    for (const hook of hooks) {
      writeFileSync(join(hooksPath, hook), '#!/bin/sh\ntouch "$0.marker"\nexit 1\n', {
        mode: 0o755,
      })
    }
    git(repo, 'config', 'core.hooksPath', hooksPath)
    await registerManagedMirror(repo, project)

    let publishedCommit: string | undefined
    const port = mirrorFixturePort(repo, {
      commit: forge.commit,
      remoteBranchTip: forge.remoteBranchTip,
      push: forge.push,
      openPullRequest: (path, namedBranch) => {
        publishedCommit = git(path, 'rev-parse', 'HEAD')
        return {
          number: 7,
          url: 'https://example.test/pull/7',
          headSha: publishedCommit,
          headRef: namedBranch,
          baseRef: 'main',
        }
      },
    })
    const [result] = await mirrorRepositoryCanon({
      project,
      dryRun: false,
      port,
      noteFailure: async () => {},
    })
    expect(result?.failed, result?.text).toBe(false)
    expect(publishedCommit).toBe(git(origin, 'rev-parse', '--verify', `refs/heads/${branch}`))
    for (const hook of hooks) {
      expect(existsSync(join(hooksPath, `${hook}.marker`))).toBe(false)
    }
  } finally {
    rmSync(repo, { recursive: true, force: true })
    rmSync(origin, { recursive: true, force: true })
  }
}, 10_000)

test('a push failure releases the checkout, then two passes publish to the same branch and pull request', async () => {
  const project = 'cm-detached-publication'
  const repo = mirrorRepository(project)
  const origin = mkdtempSync('/tmp/cm-origin-')
  const forge = canonMirrorPortFor({})
  let failPush = true
  let pr: CanonMirrorPullRequest | null = null
  const refreshed: number[] = []
  const leaseTips: (string | null)[] = []
  try {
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
}, 10_000)

test.each(['after updating origin', 'without updating origin'] as const)(
  'the next mirror uses the recorded remote tip when a push throws %s',
  async (failure) => {
    const project = 'cm-unconfirmed-push'
    const repo = mirrorRepository(project)
    const origin = mkdtempSync('/tmp/cm-origin-')
    const forge = canonMirrorPortFor({})
    const lands = failure === 'after updating origin'
    let failPush = lands
    let attemptedTip: string | null = null
    const leaseTips: (string | null)[] = []
    try {
      git(origin, 'init', '--bare')
      git(repo, 'remote', 'add', 'origin', origin)
      await registerManagedMirror(repo, project)
      const port = mirrorFixturePort(repo, {
        remoteBranchTip: forge.remoteBranchTip,
        push: (path, namedBranch, expected) => {
          leaseTips.push(expected)
          if (!failPush || lands) forge.push(path, namedBranch, expected)
          if (!failPush) return
          attemptedTip = git(path, 'rev-parse', 'HEAD')
          throw new Error('fixture push outcome unknown')
        },
      })
      const mirror = () =>
        mirrorRepositoryCanon({ project, dryRun: false, port, noteFailure: async () => {} })
      const remoteTip = () => git(origin, 'rev-parse', `refs/heads/${branch}`)
      let olderTip: string | null = null
      if (!lands) {
        expect((await mirror())[0]?.failed).toBe(false)
        olderTip = remoteTip()
        await setDoc({
          scope: 'canon',
          subject: project,
          slug: 'AGENTS.md',
          title: 'AGENTS.md',
          body: 'Updated managed context after the first publication.\n',
          reason: 'Edit the mirror fixture.',
          expectedRevision: getDoc('canon', project, 'AGENTS.md')!.revision!,
        })
        failPush = true
      }

      const failed = (await mirror())[0]
      expect(failed?.failed).toBe(true)
      expect(failed?.text).toContain('fixture push outcome unknown')
      expect(existsSync(pathIn(repo))).toBe(false)
      expect(attemptedTip).toBeTruthy()
      expect(attemptedTip).not.toBe(olderTip)
      const tipAfterFailure = remoteTip()
      expect(lands ? attemptedTip : olderTip).toBe(tipAfterFailure)

      failPush = false
      expect((await mirror())[0]?.failed).toBe(false)
      expect(leaseTips.at(-1)).toBe(tipAfterFailure)
      expect(failed?.text).toContain('push was not confirmed')
      expect(
        db()
          .query<{ head_commit: string | null }, [string]>(
            "SELECT head_commit FROM run WHERE repo=? AND job='canon-mirror' AND status='failed' ORDER BY number DESC LIMIT 1",
          )
          .get(project)?.head_commit,
      ).toBe(attemptedTip)
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(origin, { recursive: true, force: true })
    }
  },
)
