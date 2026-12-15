import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newRecordId } from '../../shared/record-id.ts'
import { addRun } from '../test/fixtures/store.ts'
import { db } from './database/db.ts'
import { searchCommand } from './record/record-commands.ts'
import { searchRecords, searchSnippet } from './search.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture(): Database {
  const d = new Database(':memory:')
  d.exec(`
    CREATE TABLE run (
      record_id TEXT PRIMARY KEY, number INTEGER NOT NULL UNIQUE, parent_run_record_id TEXT, launch_key TEXT,
      started_at TEXT NOT NULL, output_path TEXT, repo TEXT, session_id TEXT
    );
    CREATE TABLE score (number INTEGER UNIQUE, run_record_id TEXT, note TEXT);
    CREATE TABLE question (
      record_id TEXT PRIMARY KEY, number INTEGER NOT NULL UNIQUE, run_record_id TEXT, question TEXT, options TEXT,
      recommendation TEXT, why TEXT, answer TEXT, workflow_cursor_record_id TEXT, workflow_key TEXT,
      workflow_task_record_id TEXT, asked_at TEXT, answer_basis TEXT, answered_at TEXT, kind TEXT,
      jev_model TEXT, jev_pick TEXT, jev_probabilities TEXT, jev_agreed INTEGER,
      jev_question_version INTEGER, jev_fits REAL, jev_order_flipped INTEGER, answered_by TEXT,
      answered_by_name TEXT, asked_via TEXT, answerer_kind TEXT, answer_channel TEXT, answer_override_code TEXT, closed_at TEXT,
      close_reason TEXT, overturned_at TEXT, overturned_by TEXT, overturned_by_name TEXT,
      overturn_reason TEXT, replacement TEXT, filed_as TEXT, filed_ref TEXT, filed_record_id TEXT,
      filed_label TEXT, filed_at TEXT, change_seq INTEGER DEFAULT 0
    );
    CREATE TABLE workflow_cursor (
      record_id TEXT PRIMARY KEY, project TEXT, workflow_slug TEXT, mode_slug TEXT, session_id TEXT
    );
    CREATE TABLE review_lens (record_id TEXT PRIMARY KEY, run_record_id TEXT);
    CREATE TABLE review (record_id TEXT PRIMARY KEY, number INTEGER NOT NULL UNIQUE);
    CREATE TABLE review_finding (
      record_id TEXT PRIMARY KEY, review_lens_record_id TEXT, review_record_id TEXT, ordinal INTEGER,
      severity TEXT, location TEXT, evidence TEXT,
      proposed_correction TEXT, disposition TEXT, rejection_category TEXT
    );
    CREATE TABLE record_install_binding (
      id INTEGER PRIMARY KEY CHECK (id = 1), bound_at TEXT NOT NULL, record_origin TEXT
    );
  `)
  return d
}

describe('record search', () => {
  test('task keys directly link every kind of existing record without returning whole notes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orch-search-'))
    dirs.push(dir)
    const output = join(dir, 'output.txt')
    writeFileSync(output, `worker established ${'long '.repeat(80)}result`)
    const d = fixture()
    d.exec(`
      INSERT INTO run (record_id,number,parent_run_record_id,launch_key,started_at,output_path)
      VALUES ('01990000-0000-7000-8000-000000000001', 1, NULL, 'DEV-203', '2026-09-01T00:00:00Z', '${output}');
      INSERT INTO score VALUES (1, '01990000-0000-7000-8000-000000000001', 'A substantial scoring note that does not repeat its task key.');
      INSERT INTO question (record_id,number,run_record_id,question,options,recommendation,why,answer,asked_at)
      VALUES ('01990000-0000-7000-8000-000000000101', 1, '01990000-0000-7000-8000-000000000001', 'Which primitive?', NULL, NULL, NULL, 'Use read-tree.','2026-09-01T00:00:00Z');
      INSERT INTO review_lens VALUES ('01990000-0000-7000-8000-000000000201', '01990000-0000-7000-8000-000000000001');
      INSERT INTO review VALUES ('01990000-0000-7000-8000-000000000401', 1);
      INSERT INTO review_finding VALUES ('01990000-0000-7000-8000-000000000301', '01990000-0000-7000-8000-000000000201', '01990000-0000-7000-8000-000000000401', 1, 'major', 'file.ts:4', 'The guard is process-local.', 'Move it to the repository hook.', 'accepted', NULL);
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
    const d = fixture()
    d.exec(`
      INSERT INTO run (record_id,number,parent_run_record_id,launch_key,started_at,output_path)
      VALUES ('01990000-0000-7000-8000-000000000001', 1, NULL, 'DEV-1', '2026-09-01T00:00:00Z', NULL);
      INSERT INTO score VALUES (1, '01990000-0000-7000-8000-000000000001', 'Checked resolveBase() in orchestrator/src/worktree/worktree.ts:44; it preserves HEAD.');
    `)

    const file = await searchRecords(d, 'orchestrator/src/worktree/worktree.ts')
    const fn = await searchRecords(d, 'resolveBase()')
    expect(file.results[0]?.match).toBe('literal text match (weak relevance)')
    expect(fn.results[0]?.snippet).toContain('resolveBase()')
  })

  test('missing output files are reported instead of silently treated as searchable', async () => {
    const d = fixture()
    d.exec(
      `INSERT INTO run (record_id,number,parent_run_record_id,launch_key,started_at,output_path)
       VALUES ('01990000-0000-7000-8000-000000000001', 1, NULL, 'DEV-1', '2026-09-01T00:00:00Z', '/definitely/missing/output')`,
    )
    const found = await searchRecords(d, 'anything')
    expect(found.results).toEqual([])
    expect(found.unavailable_outputs).toBe(1)
  })

  test('full records are opt-in', async () => {
    const d = fixture()
    d.exec(`
      INSERT INTO run (record_id,number,parent_run_record_id,launch_key,started_at,output_path)
      VALUES ('01990000-0000-7000-8000-000000000001', 1, NULL, 'DEV-1', '2026-09-01T00:00:00Z', NULL);
      INSERT INTO score VALUES (1, '01990000-0000-7000-8000-000000000001', 'the complete note');
    `)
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
