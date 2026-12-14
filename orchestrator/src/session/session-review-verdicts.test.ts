import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { spawnFixtureGitSync } from '../../test/fixtures/spawn.ts'
import { migratedTestDatabase } from '../database/test-database.fixture.ts'
import type { WorkflowCursorListRow } from '../workflow/workflow-cursor-list.ts'
import {
  branchLandingIdentity,
  landedBranchOwesNoReviewLine,
  sessionReviewVerdictLines,
} from './session-review-verdicts.ts'

test('landing identity distinguishes unrelated history from a missing object', () => {
  const repo = mkdtempSync(join(tmpdir(), 'session-review-lineage-'))
  const database = migratedTestDatabase()
  const git = (...args: string[]) => {
    const result = spawnFixtureGitSync(args, { cwd: repo })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
    return result.stdout.toString().trim()
  }
  try {
    git('init', '-b', 'main')
    git('config', 'user.name', 'Fixture')
    git('config', 'user.email', 'fixture@example.com')
    writeFileSync(join(repo, 'main.txt'), 'main\n')
    git('add', 'main.txt')
    git('commit', '-m', 'main')
    const main = git('rev-parse', 'main')
    git('switch', '--orphan', 'feature')
    writeFileSync(join(repo, 'feature.txt'), 'feature\n')
    git('add', 'feature.txt')
    git('commit', '-m', 'feature')

    database
      .query("INSERT INTO project (record_id,name,path,settings) VALUES (?,'fixture',?,'{}')")
      .run(newRecordId(), repo)
    const branch = { project: 'fixture', branch: 'feature', taskKey: 'DEV-2877', worktree: repo }
    expect(branchLandingIdentity(branch, main, database).headIsAncestorOfTip).toBeFalse()

    rmSync(join(repo, '.git', 'objects', main.slice(0, 2), main.slice(2)))
    expect(() => branchLandingIdentity(branch, main, database)).toThrow(
      'establish it with git fetch --all --prune',
    )
  } finally {
    database.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test('landed branch review-line decisions use commit identity and ancestry', () => {
  expect(
    landedBranchOwesNoReviewLine({
      head: 'landed-tip',
      tip: 'landed-tip',
      headIsAncestorOfTip: false,
    }),
  ).toBeTrue()
  expect(
    landedBranchOwesNoReviewLine({
      head: 'pre-rebase-head',
      tip: 'landed-tip',
      headIsAncestorOfTip: true,
    }),
  ).toBeTrue()
  expect(
    landedBranchOwesNoReviewLine({
      head: null,
      tip: 'landed-tip',
      headIsAncestorOfTip: false,
    }),
  ).toBeTrue()
  expect(
    landedBranchOwesNoReviewLine({
      head: 'post-merge-head',
      tip: 'landed-tip',
      headIsAncestorOfTip: false,
    }),
  ).toBeFalse()
})

test('cursor-claimed branches skip merged heads but gather commits made after the merge', async () => {
  const database = migratedTestDatabase()
  const projectId = newRecordId()
  database
    .query(
      `INSERT INTO project (record_id,name,path,stack,canon,settings)
       VALUES (?,'fixture','/fixture','typescript',0,'{"trunk":"main"}')`,
    )
    .run(projectId)
  database
    .query(
      `INSERT INTO branch_landing_record
       (record_id,project,project_record_id,branch,tip,pr_number,merge_commit,merged_at,recorded_at)
       VALUES (?,'fixture',?,'DEV-2336-merged','recorded-tip',1,'merge','2026-11-15T12:00:00Z','2026-11-15T12:00:00Z')`,
    )
    .run(newRecordId(), projectId)
  const cursor = {
    workflow_slug: 'ship-task',
    workflow_key: 'DEV-2336',
    project: 'fixture',
    args: JSON.stringify({ branch: 'DEV-2336-merged' }),
  } as WorkflowCursorListRow
  let gatherCount = 0
  const gather = () => {
    gatherCount += 1
    return { branch: 'DEV-2336-merged', taskKey: 'DEV-2336', failure: 'gathered' }
  }
  let identity = { head: 'recorded-tip' as string | null, headIsAncestorOfTip: false }
  const lines = async () =>
    sessionReviewVerdictLines('session', [cursor], database, {
      gather,
      landingIdentity: () => identity,
    })

  expect(await lines()).toEqual([])
  expect(gatherCount).toBe(0)

  identity = { head: 'pre-rebase-head', headIsAncestorOfTip: true }
  expect(await lines()).toEqual([])
  expect(gatherCount).toBe(0)

  identity = { head: null, headIsAncestorOfTip: false }
  expect(await lines()).toEqual([])
  expect(gatherCount).toBe(0)

  identity = { head: 'post-merge-head', headIsAncestorOfTip: false }
  expect(await lines()).toHaveLength(1)
  expect(gatherCount).toBe(1)
  database.close()
})

test('a fix-defect cursor contributes its explicit branch', async () => {
  const database = migratedTestDatabase()
  const projectId = newRecordId()
  database
    .query(
      `INSERT INTO project (record_id,name,path,stack,canon,settings)
       VALUES (?,'fixture','/fixture','typescript',0,'{"trunk":"main"}')`,
    )
    .run(projectId)
  const cursor = {
    workflow_slug: 'fix-defect',
    workflow_key: 'DEV-2403',
    project: 'fixture',
    args: JSON.stringify({ branch: 'DEV-2403-work' }),
  } as WorkflowCursorListRow
  const gathered: string[] = []

  expect(
    await sessionReviewVerdictLines('session', [cursor], database, {
      gather: (branch) => {
        gathered.push(branch.branch)
        return { branch: branch.branch, taskKey: branch.taskKey, failure: 'gathered' }
      },
    }),
  ).toEqual([
    `DEV-2403: review verdict unavailable (gathered) → ${PLATFORM_SLUG} review tier DEV-2403`,
  ])
  expect(gathered).toEqual(['DEV-2403-work'])
  database.close()
})

test("a cursor uses only this session's latest writing run for its own key", async () => {
  const database = migratedTestDatabase()
  const projectId = newRecordId()
  database
    .query(
      `INSERT INTO project (record_id,name,path,stack,canon,settings)
       VALUES (?,'fixture','/fixture','typescript',0,'{"trunk":"main"}')`,
    )
    .run(projectId)
  database
    .query(
      `INSERT INTO run
       (record_id,number,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status,turn,
        project_record_id,branch,launch_key,session_id)
       VALUES (?,1,'2026-11-15','codex','implement','sha',1,'head','ok',1,?,
               'DEV-1-work','DEV-1','session')`,
    )
    .run(newRecordId(), projectId)
  const gathered: string[] = []
  const cursor = (key: string) =>
    ({
      workflow_slug: 'fix-defect',
      workflow_key: key,
      project: 'fixture',
      args: '{}',
    }) as WorkflowCursorListRow
  const options = {
    gather: (branch: { branch: string; taskKey: string | null }) => {
      gathered.push(branch.branch)
      return { branch: branch.branch, taskKey: branch.taskKey, failure: 'gathered' }
    },
  }

  expect(await sessionReviewVerdictLines('session', [cursor('DEV-2')], database, options)).toEqual(
    [],
  )
  expect(gathered).toEqual([])
  expect(await sessionReviewVerdictLines('session', [cursor('DEV-1')], database, options)).toEqual([
    `DEV-1: review verdict unavailable (gathered) → ${PLATFORM_SLUG} review tier DEV-1`,
  ])
  expect(gathered).toEqual(['DEV-1-work'])
  database.close()
})
