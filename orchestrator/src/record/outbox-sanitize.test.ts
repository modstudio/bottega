import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { PLATFORM_NAME } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { applyMigrations } from '../database/migrations.ts'
import { fixtureProjectRecordId } from '../database/test-database.fixture.ts'
import { enqueueReview, enqueueReviewFinding, enqueueReviewRead } from '../review/review-outbox.ts'
import { enqueueRunRecord } from '../run/run-outbox.ts'
import { enqueueScoreRecord } from '../score/score-outbox.ts'
import { enqueueContention, enqueueRefusalOverride } from './landing-outbox.ts'
import { outboxRowIsEligible } from './outbox-dependency.ts'
import {
  firstOutboxEvidenceRule,
  type OutboxSanitizeKind,
  sanitizeOutboxPayload,
} from './outbox-sanitize.ts'

const SECRET = 'ghp_123456789012345678901234567890123456'
const SAFE = 'ordinary evidence text'
const MASKED_SECRET = '[withheld: provider-prefix]'

type KindCase = {
  kind: OutboxSanitizeKind
  payload: Record<string, unknown>
  path: string
  plant: (payload: Record<string, unknown>) => void
}

const kinds: KindCase[] = [
  {
    kind: 'run',
    payload: {
      promptHead: SAFE,
      label: SAFE,
      error: SAFE,
      routeReason: SAFE,
      sandboxReason: SAFE,
      closeOutDetail: SAFE,
      evidenceUnvoid: { note: SAFE },
      reviewProvenance: { commands_run: [SAFE] },
    },
    path: 'sandboxReason',
    plant: (payload) => {
      payload.sandboxReason = SECRET
    },
  },
  {
    kind: 'score',
    payload: { note: SAFE, delivery: 'full' },
    path: 'note',
    plant: (payload) => {
      payload.note = SECRET
    },
  },
  {
    kind: 'question',
    payload: { question: SAFE, options: [SAFE], answer: SAFE, audits: [{ reason: SAFE }] },
    path: 'answer',
    plant: (payload) => {
      payload.answer = SECRET
    },
  },
  {
    kind: 'review',
    payload: { tierReasons: [SAFE], tierReason: SAFE, commitMessage: SAFE, outdatedReason: SAFE },
    path: 'commitMessage',
    plant: (payload) => {
      payload.commitMessage = SECRET
    },
  },
  {
    kind: 'review_lens',
    payload: { commandsRun: [SAFE, SAFE], filesCovered: [SAFE] },
    path: 'commandsRun[1]',
    plant: (payload) => {
      payload.commandsRun = [SAFE, SECRET]
    },
  },
  {
    kind: 'review_finding',
    payload: { location: SAFE, evidence: SAFE, proposedCorrection: SAFE },
    path: 'evidence',
    plant: (payload) => {
      payload.evidence = SECRET
    },
  },
  {
    kind: 'review_read',
    payload: { note: SAFE, branch: 'DEV-1' },
    path: 'note',
    plant: (payload) => {
      payload.note = SECRET
    },
  },
  {
    kind: 'landing',
    payload: { error: SAFE, steps: [{ detail: SAFE }, { detail: SAFE }] },
    path: 'steps[1].detail',
    plant: (payload) => {
      payload.steps = [{ detail: SAFE }, { detail: SECRET }]
    },
  },
  {
    kind: 'refusal_override',
    payload: { reason: SAFE, branch: 'DEV-1' },
    path: 'reason',
    plant: (payload) => {
      payload.reason = SECRET
    },
  },
  {
    kind: 'contention',
    payload: { cause: SAFE, resourceKind: 'lock' },
    path: 'cause',
    plant: (payload) => {
      payload.cause = SECRET
    },
  },
  {
    kind: 'test_flake',
    payload: { test: SAFE, file: SAFE, signal: SAFE },
    path: 'signal',
    plant: (payload) => {
      payload.signal = SECRET
    },
  },
  {
    kind: 'branch_disposal',
    payload: { note: SAFE, reason: 'abandoned' },
    path: 'note',
    plant: (payload) => {
      payload.note = SECRET
    },
  },
]

test.each(kinds)(
  '$kind withholds one planted leaf and leaves the rest',
  ({ kind, payload, path, plant }) => {
    const planted = structuredClone(payload)
    plant(planted)
    const sanitized = sanitizeOutboxPayload(kind, planted)
    expect(sanitized.withheldFields).toEqual([path])
    const serialized = JSON.stringify(sanitized)
    expect(serialized).not.toContain(SECRET)
    expect(serialized).toContain(MASKED_SECRET)
    expect(firstOutboxEvidenceRule(kind, planted)).toBe('provider-prefix')
  },
)

test('run reviewProvenance withholds a nested string leaf in place', () => {
  const sanitized = sanitizeOutboxPayload('run', {
    promptHead: SAFE,
    reviewProvenance: { commands_run: [SAFE, SECRET] },
  })
  expect(sanitized.withheldFields).toEqual(['reviewProvenance.commands_run[1]'])
  expect(sanitized.reviewProvenance).toEqual({
    commands_run: [SAFE, MASKED_SECRET],
  })
})

test('question withholds secret-shaped option elements and keeps the options array', () => {
  const sanitized = sanitizeOutboxPayload('question', {
    question: SAFE,
    options: [SAFE, SECRET],
    audits: [{ reason: SECRET }, { reason: SAFE }],
  })
  expect(sanitized.options).toEqual([SAFE, MASKED_SECRET])
  expect(sanitized.audits).toEqual([{ reason: MASKED_SECRET }, { reason: SAFE }])
  expect(sanitized.withheldFields).toEqual(['options[1]', 'audit_reason'])
})

test('a payload already carrying withheldFields is still sanitized and keeps its earlier paths', () => {
  const sanitized = sanitizeOutboxPayload('run', {
    error: SECRET,
    withheldFields: ['promptHead'],
  })
  expect(sanitized.error).toBe(MASKED_SECRET)
  expect(sanitized.withheldFields).toEqual(['promptHead', 'error'])
})

test('string leaves retain text outside a masked span', () => {
  expect(
    sanitizeOutboxPayload('run', { error: `deploy digest sha256:${'a'.repeat(64)} ready` }),
  ).toMatchObject({
    error: 'deploy digest sha256:[withheld: hex-run] ready',
    withheldFields: ['error'],
  })
})

test('a bare 64-hex evidence word stays readable', () => {
  const evidence = 'a'.repeat(64)
  expect(sanitizeOutboxPayload('score', { note: evidence })).toEqual({
    note: evidence,
    withheldFields: [],
  })
  expect(firstOutboxEvidenceRule('score', { note: evidence })).toBeNull()
})

test('task-key assignment evidence stays byte-identical while credential assignments mask', () => {
  for (const task of [
    '--arg key=DEV-1007',
    `${PLATFORM_NAME.toLowerCase()} workflow compose fix-defect --arg key=DEV-1007 --arg branch=x`,
    'key=STO-1349 and more',
    'remedy: --arg key=DEV-2568 --arg worktree=/tmp/x',
  ])
    expect(sanitizeOutboxPayload('run', { error: task })).toMatchObject({
      error: task,
      withheldFields: [],
    })
  expect(sanitizeOutboxPayload('run', { error: `api_key=${SECRET}` })).toMatchObject({
    error: '[withheld: assignment]',
    withheldFields: ['error'],
  })
  expect(sanitizeOutboxPayload('run', { error: `--arg token=${SECRET} --arg x=y` })).toMatchObject({
    error: '--arg [withheld: assignment]',
    withheldFields: ['error'],
  })
})

test('replaces unstorable code points in nested values and keys but preserves literal escape text', () => {
  const sanitized = sanitizeOutboxPayload('run', {
    nested: [{ value: 'nul\0surrogate\ud800', ['key\0\udfff']: 'literal \\u0000' }],
  })

  expect(sanitized).toMatchObject({
    nested: [{ value: 'nul\uFFFDsurrogate\uFFFD', ['key\uFFFD\uFFFD']: 'literal \\u0000' }],
  })
})

test('a sanitized run row stays eligible for the send-time payload re-check', () => {
  const database = new Database(':memory:')
  applyMigrations(database)
  fixtureProjectRecordId(database)
  database
    .query(
      `INSERT INTO run
       (number,record_id,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status,error,project_record_id)
       VALUES (42,'run-record-42','2026-09-15T01:00:00.000Z','codex','implement','sha',4,'head','ok',?,
               (SELECT record_id FROM project ORDER BY name LIMIT 1))`,
    )
    .run(SECRET)
  enqueueRunRecord(
    database,
    'run-record-42',
    '01990000-0000-7000-8000-000000000099',
    '2026-09-15T01:01:00.000Z',
  )
  const row = database
    .query<
      {
        id: number
        kind: string
        record_id: string
        row_id: string
        payload: string
        created_at: string
        attempts: number
        last_error: string | null
        synced_at: string | null
        quarantined_at: string | null
        retired_at: string | null
      },
      []
    >('SELECT * FROM outbox')
    .get()!
  const payload = JSON.parse(row.payload) as Record<string, unknown>
  expect(payload.error).toBe(MASKED_SECRET)
  expect(payload.withheldFields).toEqual(['error'])
  expect(row.payload).not.toContain(SECRET)
  expect(database.query("SELECT error FROM run WHERE record_id='run-record-42'").get()).toEqual({
    error: SECRET,
  })
  expect(outboxRowIsEligible(database, row)).toBe(true)
  database.close()
})

test('enqueue withholds a planted leaf for score, review, override, and contention', () => {
  const database = new Database(':memory:')
  applyMigrations(database)
  fixtureProjectRecordId(database)
  database
    .query(
      "INSERT INTO schema_meta (key,value) VALUES ('machine_id','01990000-0000-7000-8000-000000000099')",
    )
    .run()
  database
    .query(
      `INSERT INTO run (number,record_id,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status,project_record_id)
       VALUES (1,'01990000-0000-7000-8000-000000000010','2026-09-15T00:00:00Z','codex','implement','sha',1,'head','ok',
               (SELECT record_id FROM project ORDER BY name LIMIT 1))`,
    )
    .run()
  database
    .query(
      `INSERT INTO score (record_id, run_record_id,delivery,quality,fidelity,note,scored_at,scored_by)
       VALUES ('${newRecordId()}', '01990000-0000-7000-8000-000000000010','full','right','faithful',?,'2026-09-15T01:00:00.000Z','architect')`,
    )
    .run(SECRET)
  enqueueScoreRecord(
    database,
    '01990000-0000-7000-8000-000000000010',
    '01990000-0000-7000-8000-000000000099',
  )
  database
    .query(
      "INSERT INTO review (number,record_id,recorded_at,commit_message) VALUES (1,'review-record','2026-09-15T00:02:00Z',?)",
    )
    .run(SECRET)
  enqueueReview(database, 'review-record')
  database
    .query(
      `INSERT INTO refusal_override (record_id,code,type,subject_kind,subject_id,disposition,project,branch,tip,tree,reason,at)
       VALUES ('override-record','c','user','branch','s','accepted','fixture','DEV-1','tip','tree',?,'2026-09-15T00:03:00Z')`,
    )
    .run(SECRET)
  enqueueRefusalOverride(database, 'override-record')
  database
    .query(
      `INSERT INTO contention (record_id,at,resource_kind,resource_key,event_kind,cause)
       VALUES ('contention-record','2026-09-15T00:04:00Z','lock','resource','wait',?)`,
    )
    .run(SECRET)
  enqueueContention(database, 'contention-record')

  const byKind = Object.fromEntries(
    database
      .query<{ kind: string; payload: string }, []>('SELECT kind,payload FROM outbox')
      .all()
      .map((row) => [row.kind, JSON.parse(row.payload) as Record<string, unknown>]),
  )
  expect(byKind.score?.note).toBe(MASKED_SECRET)
  expect(byKind.score?.withheldFields).toEqual(['note'])
  expect(byKind.review?.commitMessage).toBe(MASKED_SECRET)
  expect(byKind.refusal_override?.reason).toBe(MASKED_SECRET)
  expect(byKind.contention?.cause).toBe(MASKED_SECRET)
  expect(JSON.stringify(byKind)).not.toContain(SECRET)
  database.close()
})

test('review finding and read enqueue withhold planted leaves', () => {
  const database = new Database(':memory:')
  applyMigrations(database)
  fixtureProjectRecordId(database)
  database.query("INSERT INTO schema_meta (key,value) VALUES ('machine_id','machine-record')").run()
  database
    .query(
      `INSERT INTO run (number,record_id,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status,project_record_id)
       VALUES (1,'run-record','2026-09-15T00:00:00Z','codex','review-lens','sha',1,'head','ok',
               (SELECT record_id FROM project ORDER BY name LIMIT 1))`,
    )
    .run()
  database
    .query(
      "INSERT INTO review (number,record_id,recorded_at) VALUES (1,'review-record','2026-09-15T01:00:00Z')",
    )
    .run()
  database
    .query(
      `INSERT INTO review_lens
       (record_id,review_record_id,run_record_id,lens,agent,standards_read,files_covered,commands_run,could_not_verify)
       VALUES ('lens-record','review-record','run-record','craft','codex','[]','[]',?,'[]')`,
    )
    .run(JSON.stringify([SECRET]))
  database
    .query(
      `INSERT INTO review_finding
       (record_id,review_record_id,review_lens_record_id,ordinal,severity,location,evidence,proposed_correction)
       VALUES ('finding-record','review-record','lens-record',1,'major','a.ts:1',?,'correct it')`,
    )
    .run(SECRET)
  enqueueReviewFinding(database, 'finding-record')
  database
    .query(
      `INSERT INTO review_read
       (record_id,project,branch,tip,patch_id,path_set,tier,note,recorded_at)
       VALUES ('read-record','fixture','DEV-1','tip','patch','[]',1,?,'2026-09-15T01:02:00Z')`,
    )
    .run(SECRET)
  enqueueReviewRead(database, 'read-record')
  const rows = Object.fromEntries(
    database
      .query<{ kind: string; payload: string }, []>('SELECT kind,payload FROM outbox')
      .all()
      .map((row) => [row.kind, JSON.parse(row.payload) as Record<string, unknown>]),
  )
  expect(rows.review_finding?.evidence).toBe(MASKED_SECRET)
  expect(rows.review_read?.note).toBe(MASKED_SECRET)
  expect(JSON.stringify(rows)).not.toContain(SECRET)
  database.close()
})
