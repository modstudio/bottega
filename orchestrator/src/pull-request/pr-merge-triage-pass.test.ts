import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newRecordId } from '../../../shared/record-id.ts'
import { installResolvedOverrideRequest } from '../../test/override-install.ts'
import { db, writeTransaction } from '../database/db.ts'
import { upsertProject } from '../project/projects.ts'
import { installOverrideRequest } from '../refusal-override/refusal-override-pass.ts'
import { activeReviewFunnelPolicy } from '../review-funnel/review-funnel-policy.ts'
import { admitChange, resolvePullRequestChange } from './pr-admission.ts'
import {
  cliPullRequestMergeAdapterWithPostLanding,
  mergePullRequest,
  type PullRequestMergeAdapter,
} from './pr-merge.ts'

const realAdapter = cliPullRequestMergeAdapterWithPostLanding({} as never)

function git(repo: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], { cwd: repo, stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  return result.stdout.toString().trim()
}

const repos: string[] = []
afterEach(() => {
  installOverrideRequest(null)
  for (const repo of repos.splice(0)) rmSync(repo, { recursive: true, force: true })
})

function fixture(): { repo: string; branch: string; tip: string } {
  const repo = mkdtempSync(join(tmpdir(), 'orch-merge-triage-pass-'))
  repos.push(repo)
  const branch = `DEV-2903-${crypto.randomUUID().slice(0, 8)}`
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.email', 'fixture@example.com')
  git(repo, 'config', 'user.name', 'Fixture')
  writeFileSync(join(repo, 'base.txt'), 'base\n')
  git(repo, 'add', 'base.txt')
  git(repo, 'commit', '-m', 'base')
  git(repo, 'update-ref', 'refs/remotes/origin/main', git(repo, 'rev-parse', 'HEAD'))
  git(repo, 'checkout', '-b', branch)
  writeFileSync(join(repo, 'change.txt'), 'one\n')
  git(repo, 'add', 'change.txt')
  git(repo, 'commit', '-m', 'change')
  upsertProject({
    recordId: newRecordId(),
    name: `merge-triage-pass-${crypto.randomUUID().slice(0, 8)}`,
    path: repo,
    settings: {
      trunk: 'main',
      release: { rungs: [], mergeMethod: 'squash', requiredChecks: ['test'], mergeQueue: false },
    },
  })
  return { repo, branch, tip: git(repo, 'rev-parse', 'HEAD') }
}

function commitAnother(repo: string): string {
  writeFileSync(join(repo, 'change.txt'), 'two\n')
  git(repo, 'add', 'change.txt')
  git(repo, 'commit', '-m', 'another')
  return git(repo, 'rev-parse', 'HEAD')
}

/** The real admission step with every network and forge step stubbed; a merge reaching `merge` was admitted. */
function adapterAt(branch: string, tip: string, admittedHeads: string[]): PullRequestMergeAdapter {
  return {
    ...realAdapter,
    repository: () => 'example/repository',
    view: () => ({
      nodeId: 'PR_node_id',
      number: 42,
      url: 'https://github.example/pulls/42',
      headCommit: tip,
      headBranch: branch,
      baseBranch: 'main',
      title: 'Pass triage at merge',
      state: 'OPEN',
      mergeStateStatus: 'CLEAN',
      mergeCommit: null,
    }),
    releaseDecision: () => ({ decided: true, required: [], rungs: [], error: null }),
    checks: () => [
      { name: 'test', bucket: 'pass', state: 'SUCCESS', link: 'https://checks.example/test' },
    ],
    landingState: () => ({ remoteLandingTip: 'base', mergeBase: 'base' }),
    recordAdmission: () => null,
    taskCursorAdmission: undefined,
    merge: (_cwd, _number, _method, _subject, admittedHead) => {
      admittedHeads.push(admittedHead)
      throw new Error('stop after admission')
    },
  }
}

function askTriageOverride(type: 'user' | 'bypass' = 'user'): void {
  installResolvedOverrideRequest({
    code: 'pull-request.triage-incomplete',
    type,
    reason: 'the user accepts the unreviewed change',
    rulingId: null,
  })
}

const overrideRows = () =>
  db().query('SELECT subject_id,attribution FROM refusal_override').all() as {
    subject_id: string
    attribution: string | null
  }[]

test('a merge with a triage override passes triage at the tip current at merge time', async () => {
  const { repo, branch, tip } = fixture()
  const admittedHeads: string[] = []
  askTriageOverride()
  await expect(
    mergePullRequest('42', repo, adapterAt(branch, tip, admittedHeads), db()),
  ).rejects.toThrow('stop after admission')
  expect(admittedHeads).toEqual([tip])
  expect(overrideRows().map((row) => row.subject_id)).toEqual([`${branch}@${tip}`])
})

test('a pass for tip X does not pass tip Y', async () => {
  const { repo, branch, tip } = fixture()
  const admittedHeads: string[] = []
  askTriageOverride()
  await expect(
    mergePullRequest('42', repo, adapterAt(branch, tip, admittedHeads), db()),
  ).rejects.toThrow('stop after admission')
  installOverrideRequest(null)
  const next = commitAnother(repo)
  await expect(
    mergePullRequest('42', repo, adapterAt(branch, next, admittedHeads), db()),
  ).rejects.toThrow('pull-request.merge-admission-incomplete')
  expect(admittedHeads).toEqual([tip])
})

test('a worker session is refused the triage pass at merge and spends nothing', async () => {
  const { repo, branch, tip } = fixture()
  const previous = process.env.BOTTEGA_DEPTH
  process.env.BOTTEGA_DEPTH = '1'
  try {
    askTriageOverride()
    const refusal = await mergePullRequest('42', repo, adapterAt(branch, tip, []), db()).catch(
      (error: Error) => error.message,
    )
    expect(refusal).toContain('refusal: pull-request.triage-override-architect-only')
    expect(refusal).not.toContain('proof was not checked')
    expect(overrideRows()).toEqual([])
  } finally {
    if (previous === undefined) delete process.env.BOTTEGA_DEPTH
    else process.env.BOTTEGA_DEPTH = previous
  }
})

test('a ceiling refusal at merge keeps its own code and remedy', async () => {
  const { repo, branch, tip } = fixture()
  askTriageOverride('bypass')
  const refusal = await mergePullRequest('42', repo, adapterAt(branch, tip, []), db()).catch(
    (error: Error) => error.message,
  )
  expect(refusal).toContain('refusal: pull-request.ceiling-ruling-before-ceiling')
  expect(refusal).not.toContain('proof was not checked')
  expect(overrideRows()).toEqual([])
})

test('create and merge each pass triage once with the override at the current tip', async () => {
  const { repo, branch, tip } = fixture()
  const policy = await activeReviewFunnelPolicy()
  const create = () =>
    writeTransaction(
      () =>
        admitChange(resolvePullRequestChange(repo, 'HEAD', db(), undefined, branch), db(), policy),
      db(),
    )
  askTriageOverride()
  expect(create()).toMatchObject({ kind: 'measured', complete: true })
  installOverrideRequest(null)
  askTriageOverride()
  await expect(mergePullRequest('42', repo, adapterAt(branch, tip, []), db())).rejects.toThrow(
    'stop after admission',
  )
  expect(overrideRows().map((row) => row.subject_id)).toEqual([
    `${branch}@${tip}`,
    `${branch}@${tip}`,
  ])
})
