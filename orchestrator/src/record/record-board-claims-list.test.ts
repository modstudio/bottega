import { afterAll, beforeAll, expect, test } from 'bun:test'
import type { PGlite } from '@electric-sql/pglite'
import { createHostedRecordFixture, pgliteSql } from '../../test/fixtures/hosted-record.ts'
import { installRecordPool } from '../../test/fixtures/record-pool-injection.ts'
import { listHostedBoardClaims } from './record-board-claims.ts'
import { BOARD_CLAIMS_PAGE_LIMIT } from './record-board-contract.ts'
import { decodeRecordCursor, type RecordCursor } from './record-cursor.ts'

const spaceId = '01990000-0000-7000-8000-000000026411'
const userId = '01990000-0000-7000-8000-000000026412'
const projectId = '01990000-0000-7000-8000-000000026413'
const fixtureUrl = 'postgres://board-claims-list.test/record'
const claimCount = BOARD_CLAIMS_PAGE_LIMIT * 2 + 1

let database: PGlite
let restorePool: (() => void) | undefined

function claimId(index: number): string {
  return `01990000-0000-7000-8000-${String(26420 + index).padStart(12, '0')}`
}

// Pairs of claims share a millisecond, and each page boundary (99|100, 199|200) falls inside a
// pair, so paging must compare the whole (taken_at, id) key, not taken_at alone.
function takenAt(index: number): string {
  return new Date(
    Date.parse('2026-11-20T10:00:00.000Z') + Math.floor((index + 1) / 2),
  ).toISOString()
}

beforeAll(async () => {
  database = await createHostedRecordFixture({ spaceId, userId })
  const values = Array.from({ length: claimCount }, (_, index) => {
    const holder = index % 2 === 0 ? 'even-session' : 'odd-session'
    return `('${claimId(index)}','${projectId}','task','DEV-${index}','${userId}',
      '${holder}',60000,'${takenAt(index)}','${takenAt(index)}','2099-11-20T10:00:00Z')`
  })
  await database.exec(`
    RESET ROLE;
    INSERT INTO project (id,space_id,name,key_prefixes,created_at)
    VALUES ('${projectId}','${spaceId}','claims-list',ARRAY['DEV'],now());
    INSERT INTO board_claim
      (id,project_id,subject_kind,subject_value,holder_user_id,holder_session,duration_ms,
       taken_at,renewed_at,lapses_at)
    VALUES ${values.join(',')};
    SET ROLE record_actor;
  `)
  restorePool = installRecordPool(fixtureUrl, pgliteSql(database))
})

afterAll(async () => {
  restorePool?.()
  if (database) await database.close()
})

const baseInput = () => ({
  url: fixtureUrl,
  userId,
  spaceId,
  project: 'claims-list',
  projectId,
  openOnly: true,
})

test('hosted claim list composes subject and holder filters', async () => {
  const subject = await listHostedBoardClaims({
    ...baseInput(),
    subjectKind: 'task',
    subjectValues: ['DEV-2', 'DEV-3', 'DEV-99'],
  })
  expect(subject.claims.map((claim) => claim.subject.value)).toEqual(['DEV-2', 'DEV-3', 'DEV-99'])
  expect(subject.nextCursor).toBeNull()

  const combined = await listHostedBoardClaims({
    ...baseInput(),
    subjectKind: 'task',
    subjectValues: ['DEV-2', 'DEV-3', 'DEV-99'],
    holderSession: 'odd-session',
  })
  expect(combined.claims.map((claim) => claim.subject.value)).toEqual(['DEV-3', 'DEV-99'])
})

test('hosted claim list pages every row exactly once in taken order', async () => {
  const ids: string[] = []
  let after: RecordCursor | undefined
  const cursors: Array<string | null> = []
  do {
    const page = await listHostedBoardClaims({ ...baseInput(), limit: 100, after })
    ids.push(...page.claims.map((claim) => claim.id))
    cursors.push(page.nextCursor)
    after = page.nextCursor ? decodeRecordCursor(page.nextCursor) : undefined
  } while (after)

  expect(ids).toEqual(Array.from({ length: claimCount }, (_, index) => claimId(index)))
  expect(new Set(ids).size).toBe(claimCount)
  expect(cursors.map((cursor) => cursor !== null)).toEqual([true, true, false])
})

test('an unfiltered hosted claim list is capped by the server', async () => {
  const page = await listHostedBoardClaims(baseInput())
  expect(page.claims).toHaveLength(BOARD_CLAIMS_PAGE_LIMIT)
  expect(page.nextCursor).not.toBeNull()
})
