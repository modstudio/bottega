import type { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newRecordId } from '../../shared/record-id.ts'
import { addRun } from '../test/fixtures/store.ts'
import { db } from './database/db.ts'
import { fixtureProjectRecordId, migratedTestDatabase } from './database/test-database.fixture.ts'
import { searchCommand } from './record/record-commands.ts'
import { searchRecords, searchSnippet } from './search.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const runId = '01990000-0000-7000-8000-000000000001'

function seedSearchRun(d: Database, key: string, outputPath: string | null = null): void {
  d.run(
    `INSERT INTO run (record_id,number,launch_key,started_at,output_path,agent,job,prompt_sha,prompt_bytes,prompt_head,project_record_id)
     VALUES (?,1,?,'2026-09-01T00:00:00Z',?,'codex','implement','sha',0,'',?)`,
    [runId, key, outputPath, fixtureProjectRecordId(d)],
  )
}

function seedScore(d: Database, note: string): void {
  d.run(
    `INSERT INTO score (record_id,number,run_record_id,delivery,quality,note,scored_at)
     VALUES (?,1,?,'full','right',?,'2026-09-01T00:00:00Z')`,
    [newRecordId(), runId, note],
  )
}

describe('record search', () => {
  test('task keys directly link every kind of existing record without returning whole notes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orch-search-'))
    dirs.push(dir)
    const output = join(dir, 'output.txt')
    writeFileSync(output, `worker established ${'long '.repeat(80)}result`)
    using d = migratedTestDatabase()
    seedSearchRun(d, 'DEV-203', output)
    seedScore(d, 'A substantial scoring note that does not repeat its task key.')
    d.exec(`
      INSERT INTO question (record_id,number,run_record_id,question,answer,asked_at)
      VALUES ('01990000-0000-7000-8000-000000000101', 1, '${runId}', 'Which primitive?', 'Use read-tree.','2026-09-01T00:00:00Z');
      INSERT INTO review (record_id,number,recorded_at)
      VALUES ('01990000-0000-7000-8000-000000000401',1,'2026-09-01T00:00:00Z');
      INSERT INTO review_lens (record_id,review_record_id,run_record_id,lens,agent,standards_read,files_covered,commands_run,could_not_verify)
      VALUES ('01990000-0000-7000-8000-000000000201','01990000-0000-7000-8000-000000000401','${runId}',
        'correctness','codex','[]','[]','[]','[]');
      INSERT INTO review_finding (record_id,review_lens_record_id,review_record_id,ordinal,severity,location,evidence,proposed_correction,disposition)
      VALUES ('01990000-0000-7000-8000-000000000301','01990000-0000-7000-8000-000000000201','01990000-0000-7000-8000-000000000401',
        1,'major','file.ts:4','The guard is process-local.','Move it to the repository hook.','accepted');
    `)

    const found = await searchRecords(d, 'dev-203')
    expect(found.results.map((result) => result.source)).toEqual([
      'score',
      'ruling',
      'review',
      'output',
    ])
    expect(found.results.every((result) => result.match === 'direct task link')).toBe(true)
    expect(found.results.map((result) => result.id)).toEqual([1, 1, '1/1', 1])
    expect(
      found.results.find((result) => result.source === 'output')!.snippet.length,
    ).toBeLessThanOrEqual(242)
  })

  test('file and function searches are literal and honestly marked weak', async () => {
    using d = migratedTestDatabase()
    seedSearchRun(d, 'DEV-1')
    seedScore(
      d,
      'Checked resolveBase() in orchestrator/src/worktree/worktree.ts:44; it preserves HEAD.',
    )

    const file = await searchRecords(d, 'orchestrator/src/worktree/worktree.ts')
    const fn = await searchRecords(d, 'resolveBase()')
    expect(file.results[0]?.match).toBe('literal text match (weak relevance)')
    expect(fn.results[0]?.snippet).toContain('resolveBase()')
  })

  test('missing output files are reported instead of silently treated as searchable', async () => {
    using d = migratedTestDatabase()
    seedSearchRun(d, 'DEV-1', '/definitely/missing/output')
    const found = await searchRecords(d, 'anything')
    expect(found.results).toEqual([])
    expect(found.unavailable_outputs).toBe(1)
  })

  test('full records are opt-in', async () => {
    using d = migratedTestDatabase()
    seedSearchRun(d, 'DEV-1')
    seedScore(d, 'the complete note')
    expect((await searchRecords(d, 'complete')).results[0]).not.toHaveProperty('content')
    expect((await searchRecords(d, 'complete', 20, true)).results[0]?.content).toBe(
      'the complete note',
    )
  })

  test('snippets put a late match in view', () => {
    const snippet = searchSnippet(`${'before '.repeat(80)}needle after`, 'needle', false)
    expect(snippet).toStartWith('…')
    expect(snippet).toContain('needle')
  })

  test('search command JSON keeps numeric record_id and hides the internal id name', async () => {
    const run = addRun({ agent: 'codex', job: 'implement', status: 'ok' })
    db()
      .query(
        `INSERT INTO score (record_id, run_record_id,delivery,quality,fidelity,note,scored_at,scored_by)
         VALUES ('${newRecordId()}', ?,'full','right','faithful',?,datetime('now'),'architect')`,
      )
      .run(run, 'unique search json note')
    const lines: string[] = []
    await searchCommand(
      'unique search json note',
      { limit: 20, full: false, json: true },
      {
        log: (value) => lines.push(String(value)),
        setExitCode: () => {},
      },
    )
    const result = JSON.parse(lines[0]!).results[0]
    expect(result.record_id).toBeNumber()
    expect(result).not.toHaveProperty('id')
    expect(result.run_record_id).toMatch(/^[0-9a-f-]{36}$/)
    expect(result.root_run_record_id).toBe(result.run_record_id)
  })
})
