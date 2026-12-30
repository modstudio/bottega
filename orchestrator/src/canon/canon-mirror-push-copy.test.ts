import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { newRecordId } from '../../../shared/record-id.ts'
import { getDoc } from '../../test/fixtures/doc-local-read.ts'
import { git } from '../../test/fixtures/offline-branch-landing.ts'
import { db } from '../database/db.ts'
import { setDoc } from '../doc/docs.ts'
import { projectAt } from '../project/projects.ts'
import { checkPushedTip } from '../pull-request/pr-pushed-tip.ts'
import { applyHydration } from './canon-apply.ts'
import { checkCanonExactCopy, checkStoredCanonExactCopy } from './canon-exact-copy.ts'
import { collectCanonTreeAtRef } from './canon-files.ts'
import { planHydration } from './canon-hydrate.ts'
import { mirrorRepository, registerManagedMirror } from './canon-mirror-ownership.fixture.ts'
import { storedRepositoryCanonRows } from './canon-stored-rows.ts'

const branch = 'DEV-1002-canon-mirror'
const remoteRef = `refs/heads/${branch}`
function recordPublication(repo: string, name: string, commit: string): void {
  db()
    .query(`INSERT INTO run (record_id,number,started_at,agent,job,repo,project_record_id,cwd,launch_key,head_commit,prompt_sha,prompt_bytes,prompt_head,status)
    VALUES (?, (SELECT COALESCE(MAX(number),0)+1 FROM run),?,'(architect)','canon-mirror',?,?,?,'DEV-1002',?,'fixture',0,'','running')`)
    .run(newRecordId(), new Date().toISOString(), name, projectAt(repo)!.recordId, repo, commit)
}

test('push checks a real mirror commit and refuses an extra file or a missed byte', async () => {
  const name = 'canon-push-copy'
  const repo = mirrorRepository(name)
  try {
    await registerManagedMirror(repo, name)
    const rows = await storedRepositoryCanonRows(name)
    applyHydration(repo, planHydration({ rows, tree: [] }))
    git(repo, 'add', '-A')
    git(repo, 'commit', '-m', 'fixture hydration')
    const tip = git(repo, 'rev-parse', 'HEAD')
    expect(await checkPushedTip(repo, tip, remoteRef)).toMatchObject({
      complete: false,
      refusal: expect.stringContaining('not recorded'),
    })
    recordPublication(repo, name, tip)
    const baselineStarted = performance.now()
    expect(await checkPushedTip(repo, tip, 'refs/heads/unrecorded')).toMatchObject({
      known: false,
      complete: true,
    })
    const baselineMs = performance.now() - baselineStarted
    const start = performance.now()
    expect(await checkPushedTip(repo, tip, remoteRef)).toMatchObject({
      known: true,
      complete: true,
      refusal: null,
    })
    console.info(
      `Canon mirror exact push check ${(performance.now() - start).toFixed(1)} ms, baseline ${baselineMs.toFixed(1)} ms`,
    )

    writeFileSync(join(repo, 'extra.txt'), 'extra')
    git(repo, 'add', 'extra.txt')
    git(repo, 'commit', '-m', 'extra file')
    const extra = git(repo, 'rev-parse', 'HEAD')
    recordPublication(repo, name, extra)
    expect(await checkPushedTip(repo, extra, remoteRef)).toMatchObject({
      complete: false,
      refusal: expect.stringContaining('unexpected changed path "extra.txt"'),
    })

    git(repo, 'reset', '--hard', tip)
    writeFileSync(join(repo, 'AGENTS.md'), 'Managed context!\n')
    git(repo, 'commit', '-am', 'change a byte')
    const edited = git(repo, 'rev-parse', 'HEAD')
    recordPublication(repo, name, edited)
    expect(await checkPushedTip(repo, edited, remoteRef)).toMatchObject({
      complete: false,
      refusal: expect.stringContaining('merge result differs from hydration'),
    })
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('push refuses a clean merge that retains a landed edit on other canon lines', async () => {
  const name = 'canon-push-landing-edit'
  const repo = mirrorRepository(name)
  try {
    await registerManagedMirror(repo, name)
    const baseline = 'Old start.\n\n\n\nOld ending.\n'
    const desired = baseline.replace('Old ending.', 'Store ending.')
    await setDoc({
      scope: 'canon',
      subject: name,
      slug: 'AGENTS.md',
      title: 'AGENTS.md',
      body: desired,
      reason: 'change fixture ending',
      expectedRevision: getDoc('canon', name, 'AGENTS.md')!.revision!,
    })
    writeFileSync(join(repo, 'AGENTS.md'), baseline)
    symlinkSync('AGENTS.md', join(repo, 'CLAUDE.md'))
    git(repo, 'add', '-A')
    git(repo, 'commit', '-m', 'baseline canon')
    const baselineTip = git(repo, 'rev-parse', 'HEAD')
    const rows = await storedRepositoryCanonRows(name)
    applyHydration(
      repo,
      planHydration({ rows, tree: collectCanonTreeAtRef(repo, baselineTip).tree }),
    )
    git(repo, 'add', '-A')
    git(repo, 'commit', '-m', 'fixture hydration')
    const tip = git(repo, 'rev-parse', 'HEAD')
    recordPublication(repo, name, tip)

    git(repo, 'checkout', '--detach', baselineTip)
    writeFileSync(join(repo, 'AGENTS.md'), baseline.replace('Old start.', 'Landed start.'))
    git(repo, 'commit', '-am', 'landing edit')
    git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    expect(await checkPushedTip(repo, tip, remoteRef)).toMatchObject({
      complete: false,
      refusal: expect.stringContaining('merge result differs from hydration at "AGENTS.md"'),
    })
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('a failed store read or git read is never an exact copy', async () => {
  const name = 'canon-push-unreadable'
  const repo = mirrorRepository(name)
  const unreadable = new Database(':memory:')
  try {
    await registerManagedMirror(repo, name)
    const rows = await storedRepositoryCanonRows(name)
    applyHydration(repo, planHydration({ rows, tree: [] }))
    git(repo, 'add', '-A')
    git(repo, 'commit', '-m', 'fixture hydration')
    const commit = git(repo, 'rev-parse', 'HEAD')
    recordPublication(repo, name, commit)
    const target = { project: projectAt(repo)!, cwd: repo, branch, commit }
    expect(checkCanonExactCopy(target, rows)).toEqual({ exact: true })
    expect(await checkStoredCanonExactCopy(target, unreadable)).toEqual({
      exact: false,
      reason: expect.stringContaining('could not read authoritative canon'),
    })
    git(repo, 'update-ref', '-d', 'refs/remotes/origin/main')
    expect(checkCanonExactCopy(target, rows)).toEqual({
      exact: false,
      reason: expect.stringContaining('could not verify the canon copy'),
    })
  } finally {
    unreadable.close()
    rmSync(repo, { recursive: true, force: true })
  }
})
