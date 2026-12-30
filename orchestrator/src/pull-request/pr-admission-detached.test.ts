import { expect, spyOn, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  addProject,
  git,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import { db } from '../database/db.ts'
import { serializePathSet } from '../review/review-group.ts'
import { reviewFunnelPolicyAt } from '../review-funnel/review-funnel-policy.ts'
import {
  createPullRequest,
  createPullRequestAdmittedWithPolicy,
  resolvePullRequestChange,
} from './pr-admission.ts'
import { checkPushedTip } from './pr-pushed-tip.ts'

test('the mirror opens a pull request from detached HEAD when its pushed branch has an older merged PR', async () => {
  const repo = gitRepository('detached-pr')
  const branch = 'DEV-1002-canon-mirror'
  const url = 'https://github.example/pull/7'
  const spawn = Bun.spawnSync.bind(Bun)
  const mergedUrl = 'https://github.example/pull/6'
  let previousHead = ''
  let previousState = 'MERGED'
  let previousMergeability = 'CLEAN'
  let currentHead = ''
  let createCalls = 0
  const commands = spyOn(Bun, 'spawnSync').mockImplementation(((argv: string[], options) => {
    if (argv[0] !== 'gh') return spawn(argv, options)
    if (argv[1] === 'pr' && argv[2] === 'create') {
      createCalls++
      const opened = argv.includes('--head') && argv[argv.indexOf('--head') + 1] === branch
      return commandResult(opened, url)
    }
    const pullRequest = createCalls
      ? { number: 7, url, state: 'OPEN', headRefOid: currentHead, mergeStateStatus: 'CLEAN' }
      : {
          number: 6,
          url: mergedUrl,
          state: previousState,
          headRefOid: previousHead,
          mergeStateStatus: previousMergeability,
        }
    return commandResult(true, JSON.stringify(pullRequest))
  }) as typeof Bun.spawnSync)
  try {
    const projectId = addProject('detached-pr', repo)
    db()
      .query(`INSERT INTO run (record_id,number,started_at,agent,job,repo,project_record_id,cwd,launch_key,prompt_sha,prompt_bytes,prompt_head,status)
      VALUES (?,1,?,'(architect)','canon-mirror','detached-pr',?,?,'DEV-1002','fixture',0,'','running')`)
      .run(newRecordId(), new Date().toISOString(), projectId, repo)
    git(repo, 'remote', 'add', 'origin', repo)
    git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    previousHead = git(repo, 'rev-parse', 'HEAD')
    git(repo, 'checkout', '--detach')
    writeFileSync(join(repo, 'AGENTS.md'), 'Managed context.\n')
    git(repo, 'add', 'AGENTS.md')
    git(repo, 'commit', '-m', 'DEV-1002 sync canon')
    git(repo, 'update-ref', `refs/remotes/origin/${branch}`, 'HEAD')
    await expect(createPullRequest([], {}, repo)).rejects.toThrow('detached HEAD')
    const policy = await reviewFunnelPolicyAt('builtin')
    const create = () =>
      createPullRequestAdmittedWithPolicy(
        ['--title', 'DEV-1002 sync canon'],
        repo,
        policy,
        {},
        branch,
      )
    expect(create).toThrow('pull-request.triage-incomplete')
    const change = resolvePullRequestChange(repo, 'HEAD', db(), undefined, branch)
    currentHead = change.tip
    const oldHead = previousHead
    previousHead = currentHead
    previousMergeability = 'UNKNOWN'
    expect(create().output).toBe(`pull request already merged: ${mergedUrl}`)
    previousState = 'CLOSED'
    expect(create).toThrow(`pull request already closed: ${mergedUrl}`)
    expect(
      db().query('SELECT tip, pr_number FROM landing_triage_snapshot WHERE branch=?').all(branch),
    ).toEqual([])
    previousHead = oldHead
    previousState = 'MERGED'
    expect(await checkPushedTip(repo, change.tip, `refs/heads/${branch}`)).toMatchObject({
      known: true,
      complete: false,
    })
    db()
      .query(`INSERT INTO review_read
      (record_id,project,project_record_id,branch,tip,patch_id,zero_context_patch_id,path_set,tier,note,session_id,recorded_at)
      VALUES (?,'detached-pr',?,?,?,?,?,?,0,'read the generated patch','architect-fixture',?)`)
      .run(
        newRecordId(),
        projectId,
        branch,
        change.tip,
        change.group.patchId,
        change.group.zeroContextPatchId,
        serializePathSet(change.group.pathSet),
        new Date().toISOString(),
      )
    const result = create()
    expect(result.output).toBe(url)
    expect(createCalls).toBe(1)
    expect(
      db().query('SELECT tip, pr_number FROM landing_triage_snapshot WHERE branch=?').all(branch),
    ).toEqual([{ tip: currentHead, pr_number: 7 }])
    expect(git(repo, 'branch', '--list', branch)).toBe('')
  } finally {
    commands.mockRestore()
    removeGitRepository(repo)
  }
})

function commandResult(ok: boolean, output: string) {
  return {
    exitCode: ok ? 0 : 1,
    success: ok,
    stdout: Buffer.from(ok ? output : ''),
    stderr: Buffer.from(ok ? '' : 'pull request unavailable or missing its explicit head'),
  }
}
