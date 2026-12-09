// concern: run-prompt-record
/** Records the bound prompt file and its complete run-row identity together. */
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { db } from '../database/db.ts'
import { sha } from './prompt-sha.ts'

export function recordRunPrompt(promptPath: string, prompt: string, runId: string): void {
  writeFileSync(join(dirname(promptPath), 'bound-prompt.txt'), prompt)
  db()
    .query('UPDATE run SET prompt_sha=?, prompt_bytes=?, prompt_path=? WHERE record_id=?')
    .run(sha(prompt), Buffer.byteLength(prompt), promptPath, runId)
}
