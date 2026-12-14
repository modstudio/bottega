import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { newRecordId } from '../../../shared/record-id.ts'
import { applyMigrations } from '../database/migrations.ts'
import { requireBranchRunOwner } from './review-read.ts'
import { reviewReadRemedy } from './review-read-remedy.ts'

test('a non-owner refusal names the selected branch and the cwd remedy', () => {
  const database = new Database(':memory:')
  applyMigrations(database)
  const projectId = newRecordId()
  database
    .query(
      "INSERT INTO project (record_id,name,path,settings) VALUES (?,'fixture','/fixture','{}')",
    )
    .run(projectId)
  database
    .query(
      `INSERT INTO run
        (record_id,number,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status,repo,project_record_id,branch,session_id)
       VALUES (?,1,'2026-12-14','codex','implementation','sha',1,'head','running','fixture',?,'main','owner-session')`,
    )
    .run(newRecordId(), projectId)

  expect(() => requireBranchRunOwner(database, 'fixture', 'main', 'foreign-session')).toThrow(
    `branch main from --cwd or the current directory; ${reviewReadRemedy({})}`,
  )
})

test('Review read remedies built outside the one builder', () => {
  const began = performance.now()
  const repositoryRoot = resolve(import.meta.dir, '../../..')
  const builder = 'orchestrator/src/review/review-read-remedy.ts'
  const violations: string[] = []

  for (const relativePath of new Bun.Glob('orchestrator/**/*.ts').scanSync(repositoryRoot)) {
    if (relativePath === builder || relativePath.endsWith('.test.ts')) continue
    const source = readFileSync(resolve(repositoryRoot, relativePath), 'utf8')
    if (source.includes('review read --')) violations.push(relativePath)
  }

  const elapsedMs = performance.now() - began
  console.log(
    `Class guard: Review read remedies built outside the one builder (before 4, after ${violations.length}); ${elapsedMs.toFixed(3)}ms`,
  )
  expect(violations).toEqual([])
})
