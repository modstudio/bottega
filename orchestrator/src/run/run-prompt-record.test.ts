import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { db } from '../database/db.ts'
import { fixtureProjectRecordId } from '../database/test-database.fixture.ts'
import { recordRunPrompt } from './run-prompt-record.ts'

test('recording a bound prompt preserves the original and stores its complete identity', () => {
  const directory = mkdtempSync(join(tmpdir(), 'bound-prompt-'))
  const promptPath = join(directory, 'prompt.txt')
  writeFileSync(promptPath, 'original')
  fixtureProjectRecordId(db())
  const run = db()
    .query<{ id: string }, []>(`INSERT INTO run
    (record_id,number,started_at,agent,job,prompt_sha,spec_sha,prompt_bytes,prompt_head,status,turn,project_record_id)
    VALUES (lower(hex(randomblob(4))) || '-0000-7000-8000-' || lower(hex(randomblob(6))),(SELECT COALESCE(MAX(number),0)+1 FROM run),datetime('now'),'codex','implement','sha','spec',8,'head','running',1,
            (SELECT record_id FROM project ORDER BY name LIMIT 1))
    RETURNING record_id AS id`)
    .get()!

  recordRunPrompt(promptPath, 'original\n\nnotice', run.id)

  expect(readFileSync(promptPath, 'utf8')).toBe('original')
  expect(readFileSync(join(directory, 'bound-prompt.txt'), 'utf8')).toContain('notice')
  expect(db().query('SELECT prompt_path FROM run WHERE record_id=?').get(run.id)).toEqual({
    prompt_path: promptPath,
  })
})
