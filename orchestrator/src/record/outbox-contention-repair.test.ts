import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { PLATFORM_SPACE_ID } from '../../../shared/record/schema.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { fixtureProjectRecordId, migratedTestDatabase } from '../database/test-database.fixture.ts'
import { SYNTHETIC_LIFECYCLE_JOBS } from '../run/synthetic-lifecycle-job.ts'
import { enqueueContention } from './landing-outbox.ts'
import { CONTENDED_RUN_REFERENCE } from './record-evidence-references.ts'
import { syncRecord } from './record-sync.ts'
import type { RecordSyncRequest } from './record-sync-contract.ts'
import { recordSyncReferenceRefusal } from './record-sync-decision.ts'

const AT = '2026-12-28T20:30:00.000Z'
const MACHINE = newRecordId()
const USER = newRecordId()

function insertRun(local: Database, job: string): string {
  fixtureProjectRecordId(local)
  const id = newRecordId()
  local
    .query(`INSERT INTO run
    (number,record_id,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status,project_record_id)
    VALUES ((SELECT COUNT(*)+1 FROM run),?,?,'codex',?,'sha',1,'head','ok',(SELECT record_id FROM project ORDER BY name LIMIT 1))`)
    .run(id, AT, job)
  return id
}

function client(received: RecordSyncRequest['rows']) {
  return {
    whoami: async () => ({
      user: { id: USER },
      activeSpaceId: PLATFORM_SPACE_ID,
      personalSpaceId: PLATFORM_SPACE_ID,
      memberships: [{ space_id: PLATFORM_SPACE_ID, slug: 'fixture', permission: 'write' }],
    }),
    sync: async (request: RecordSyncRequest) => {
      received.push(...request.rows)
      return {
        results: request.rows.map((row) => ({ id: row.id, status: 'synced' as const })),
      }
    },
  }
}

function options(local: Database, received: RecordSyncRequest['rows']) {
  return {
    local,
    identity: { id: MACHINE, name: 'test-machine' },
    client: client(received),
    projectSpaces: { 'run-fixture': PLATFORM_SPACE_ID },
    now: () => AT,
    skipHistoryUpload: true,
  }
}

test.each([...SYNTHETIC_LIFECYCLE_JOBS, 'ordinary'])(
  'sync delivers a new wait for %s',
  async (job) => {
    using local = migratedTestDatabase()
    const runId = insertRun(local, job)
    const id = newRecordId()
    local
      .query(`INSERT INTO contention
    (record_id,at,resource_kind,resource_key,event_kind,duration_ms,cause,run_record_id)
    VALUES (?,?,'lock','wait-fixture','wait',42,'git-add',?)`)
      .run(id, AT, runId)
    enqueueContention(local, id, AT)
    const queued = local
      .query<{ payload: string }, []>("SELECT payload FROM outbox WHERE kind='contention'")
      .get()!
    expect(JSON.parse(queued.payload)).toMatchObject({
      runId: job === 'ordinary' ? runId : null,
      cause: 'git-add',
    })
    const received: RecordSyncRequest['rows'] = []
    expect(await syncRecord(options(local, received))).toMatchObject({
      pushed: 1,
      failed: 0,
      pending: 0,
    })
    expect(received).toEqual([expect.objectContaining({ kind: 'contention' })])
    expect(JSON.parse(received[0]!.payload)).toMatchObject({
      runId: job === 'ordinary' ? runId : null,
    })
    expect(local.query('SELECT run_record_id FROM contention WHERE record_id=?').get(id)).toEqual({
      run_record_id: runId,
    })
  },
)

function insertOutbox(local: Database, kind: string, runId: string, reason: string | null = null) {
  const id = newRecordId()
  const payload = JSON.stringify(kind === 'score' ? { id: runId } : { id, runId, cause: 'git-add' })
  return local
    .query<{ id: number }, [string, string, string, string, string, string | null, string | null]>(`
    INSERT INTO outbox (record_id,kind,row_id,payload,created_at,quarantined_at,quarantine_reason)
    VALUES (?,?,?,?,?,?,?) RETURNING id
  `)
    .get(newRecordId(), kind, id, payload, AT, reason === null ? null : AT, reason)!.id
}

const refused = (id: string) => recordSyncReferenceRefusal({ kind: CONTENDED_RUN_REFERENCE, id })

test('sync repairs pending waits and retries only waits quarantined for their synthetic run', async () => {
  using local = migratedTestDatabase()
  const synthetic = insertRun(local, 'landing-tree')
  const ordinary = insertRun(local, 'ordinary')
  const unknown = newRecordId()
  const quarantined = insertOutbox(local, 'contention', synthetic, refused(synthetic))
  const pending = insertOutbox(local, 'contention', synthetic)
  const unchanged = [
    insertOutbox(local, 'contention', ordinary, refused(ordinary)),
    insertOutbox(local, 'contention', unknown, refused(unknown)),
    insertOutbox(local, 'contention', synthetic, refused(ordinary)),
    insertOutbox(local, 'contention', synthetic, 'payload exceeds the sync request byte limit'),
    insertOutbox(local, 'score', synthetic, refused(synthetic)),
  ]
  const read = local.query('SELECT * FROM outbox WHERE id=?')
  const held = unchanged.map((id) => read.get(id))
  const received: RecordSyncRequest['rows'] = []
  const sync = options(local, received)
  expect(await syncRecord(sync)).toMatchObject({ pushed: 2, failed: 0, pending: 0, repaired: 2 })
  expect(received.map((row) => row.id)).toEqual([quarantined, pending])
  for (const id of [quarantined, pending]) {
    expect(read.get(id)).toMatchObject({ synced_at: AT, quarantined_at: null })
    const row = read.get(id) as { payload: string }
    expect(JSON.parse(row.payload)).toMatchObject({ runId: null, cause: 'git-add' })
  }
  const audit = local.query(
    'SELECT outbox_id,disposition,error,reason FROM outbox_quarantine_audit ORDER BY id',
  )
  const expectedAudit = [
    {
      outbox_id: quarantined,
      disposition: 'retry',
      error: refused(synthetic),
      reason: `run ${synthetic} is never sent to the hosted record`,
    },
  ]
  expect(audit.all()).toEqual(expectedAudit)
  expect(unchanged.map((id) => read.get(id))).toEqual(held)
  expect(await syncRecord(sync)).toMatchObject({ pushed: 0, pending: 0 })
  expect(received).toHaveLength(2)
  expect(audit.all()).toEqual(expectedAudit)
})

test('sync blocks other evidence that names a local synthetic run', async () => {
  using local = migratedTestDatabase()
  const runId = insertRun(local, 'hook-tree')
  const id = insertOutbox(local, 'score', runId)
  const received: RecordSyncRequest['rows'] = []
  expect(await syncRecord(options(local, received))).toMatchObject({
    pushed: 0,
    failed: 0,
    blocked: [
      {
        id,
        kind: 'score',
        parentRecordId: runId,
        cause: 'run-never-sent',
        reason: expect.stringContaining('never sent'),
      },
    ],
  })
  expect(received).toEqual([])
})
