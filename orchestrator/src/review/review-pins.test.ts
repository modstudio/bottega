import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newRecordId } from '../../../shared/record-id.ts'
import { spawnFixtureGitSync } from '../../test/fixtures/spawn.ts'
import { migratedTestDatabase } from '../database/test-database.fixture.ts'
import { pinRef, reviewPins } from './review-pins.ts'

test('review pins distinguish an unrelated branch from a missing trunk object', () => {
  const repo = mkdtempSync(join(tmpdir(), 'review-pins-lineage-'))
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
    const trunk = git('rev-parse', 'main')
    git('switch', '--orphan', 'feature')
    writeFileSync(join(repo, 'feature.txt'), 'feature\n')
    git('add', 'feature.txt')
    git('commit', '-m', 'feature')
    const feature = git('rev-parse', 'HEAD')

    const projectId = newRecordId()
    const runId = newRecordId()
    const reviewId = newRecordId()
    database
      .query(
        'INSERT INTO project (record_id,name,path,settings) VALUES (?,\'fixture\',?,\'{"trunk":"main"}\')',
      )
      .run(projectId, repo)
    database
      .query(
        `INSERT INTO run
           (record_id,number,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status,
            repo,project_record_id,branch,head_commit)
         VALUES (?,1,'2026-12-14','codex','review-lens','sha',1,'head','ok',
            'fixture',?,'feature',?)`,
      )
      .run(runId, projectId, feature)
    database
      .query("INSERT INTO review (record_id,number,recorded_at) VALUES (?,1,'2026-12-14')")
      .run(reviewId)
    database
      .query(
        `INSERT INTO review_lens
           (record_id,review_record_id,run_record_id,lens,agent,standards_read,files_covered,
            commands_run,could_not_verify)
         VALUES (?,?,?,'correctness','codex','[]','[]','[]','[]')`,
      )
      .run(newRecordId(), reviewId, runId)
    git('update-ref', pinRef(runId), feature)

    expect(reviewPins(false, database)[0]?.landed).toBeFalse()

    rmSync(join(repo, '.git', 'objects', trunk.slice(0, 2), trunk.slice(2)))
    expect(() => reviewPins(false, database)).toThrow('establish it with git fetch --all --prune')
  } finally {
    database.close()
    rmSync(repo, { recursive: true, force: true })
  }
})
