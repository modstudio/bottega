import { expect, test } from 'bun:test'
import { createHostedRecordFixture, pgliteSql } from '../../test/fixtures/hosted-record.ts'
import { installRecordPool } from '../../test/fixtures/record-pool-injection.ts'
import { bucketBoardReachDelay } from '../board/board-reach-delay.ts'
import { listHostedBoardReach } from './record-board-reach.ts'
import { decodeRecordCursor } from './record-cursor.ts'

const spaceId = '01990000-0000-7000-8000-000000027671'
const userId = '01990000-0000-7000-8000-000000027672'
const otherUserId = '01990000-0000-7000-8000-000000027673'
const secondSpaceId = '01990000-0000-7000-8000-000000027684'
const fixtureUrl = 'postgres://record-board-reach.test/record'

test('hosted board reach lists only caller receipts across pages and preserves unknown machines', async () => {
  const database = await createHostedRecordFixture({ spaceId, userId })
  const restorePool = installRecordPool(fixtureUrl, pgliteSql(database))
  try {
    await database.exec(`
      RESET ROLE;
      INSERT INTO "user" (id,email,name,created_at)
      VALUES ('${otherUserId}','other-reach@example.test','Other reach user',now());
      INSERT INTO membership (id,space_id,user_id,role,permission,created_at)
      VALUES ('01990000-0000-7000-8000-000000027674','${spaceId}','${otherUserId}',
        'member','write',now());
      INSERT INTO space (id,name,slug,created_at)
      VALUES ('${secondSpaceId}','Second reach space','second-reach-space',now());
      INSERT INTO membership (id,space_id,user_id,role,permission,created_at)
      VALUES ('01990000-0000-7000-8000-000000027685','${secondSpaceId}','${userId}',
        'member','write',now());
      INSERT INTO project (id,space_id,name,key_prefixes,created_at)
      VALUES
        ('01990000-0000-7000-8000-000000027675','${spaceId}',
         'reach-project',ARRAY['REACH'],now()),
        ('01990000-0000-7000-8000-000000027686','${secondSpaceId}',
         'second-reach-project',ARRAY['SECONDREACH'],now());
      INSERT INTO machine (id,user_id,name,short_name,registered_at,last_seen)
      VALUES
        ('01990000-0000-7000-8000-000000027676','${userId}',
         'reach-machine.example.test','reach-machine',now(),now()),
        ('01990000-0000-7000-8000-000000027687','${userId}',
         'recent-machine.example.test','recent-machine',now(),now());
      INSERT INTO board_presence
        (id,space_id,user_id,session,project_id,role,machine_id,first_seen,last_seen)
      VALUES
        ('01990000-0000-7000-8000-000000027677','${secondSpaceId}','${userId}',
         'reader-known','01990000-0000-7000-8000-000000027686','architect',
         '01990000-0000-7000-8000-000000027676','2026-12-09T11:59:30Z',
         '2026-12-09T12:05:00Z'),
        ('01990000-0000-7000-8000-000000027688','${spaceId}','${userId}',
         'reader-multiple','01990000-0000-7000-8000-000000027675','architect',
         '01990000-0000-7000-8000-000000027676','2026-12-09T12:01:00Z',
         '2026-12-09T12:04:00Z'),
        ('01990000-0000-7000-8000-000000027689','${secondSpaceId}','${userId}',
         'reader-multiple','01990000-0000-7000-8000-000000027686','architect',
         '01990000-0000-7000-8000-000000027687','2026-12-09T12:01:30Z',
         '2026-12-09T12:06:00Z');
      INSERT INTO board_message
        (id,author_user_id,author_session,kind,purpose,audience,title,body,ack_required,
         expires_at,created_at,scope_project_ids)
      VALUES ('01990000-0000-7000-8000-000000027678','${userId}','author-session',
        'notice','information','projects','Reach root','root',false,'2026-12-10T12:00:00Z',
        '2026-12-09T11:59:00Z',ARRAY['01990000-0000-7000-8000-000000027675']::uuid[]);
      INSERT INTO board_message
        (id,author_user_id,author_session,kind,thread_root_id,body,ack_required,created_at,
         scope_project_ids)
      VALUES
        ('01990000-0000-7000-8000-000000027679','${userId}','author-session','reply',
         '01990000-0000-7000-8000-000000027678','first reply',false,
         '2026-12-09T12:00:00Z',ARRAY['01990000-0000-7000-8000-000000027675']::uuid[]),
        ('01990000-0000-7000-8000-000000027680','${userId}','author-session','reply',
         '01990000-0000-7000-8000-000000027678','second reply',false,
         '2026-12-09T12:01:00Z',ARRAY['01990000-0000-7000-8000-000000027675']::uuid[]),
        ('01990000-0000-7000-8000-000000027690','${userId}','author-session','reply',
         '01990000-0000-7000-8000-000000027678','third reply',false,
         '2026-12-09T12:02:00Z',ARRAY['01990000-0000-7000-8000-000000027675']::uuid[]);
      INSERT INTO board_receipt
        (id,message_id,reader_user_id,reader_session,audience_at_posting,delivered_at)
      VALUES
        ('01990000-0000-7000-8000-000000027681',
         '01990000-0000-7000-8000-000000027679','${userId}','reader-known',true,
         '2026-12-09T12:00:30Z'),
        ('01990000-0000-7000-8000-000000027682',
         '01990000-0000-7000-8000-000000027679','${otherUserId}','other-reader',true,
         '2026-12-09T12:00:40Z'),
        ('01990000-0000-7000-8000-000000027683',
         '01990000-0000-7000-8000-000000027680','${userId}','reader-unknown',true,
         '2026-12-09T12:01:30Z'),
        ('01990000-0000-7000-8000-000000027691',
         '01990000-0000-7000-8000-000000027690','${userId}','reader-multiple',true,
         '2026-12-09T12:02:30Z');
    `)

    const first = await listHostedBoardReach({
      url: fixtureUrl,
      spaceId,
      spaceIds: [spaceId, secondSpaceId],
      userId,
      since: '2026-12-09T11:00:00.000Z',
      limit: 1,
    })
    expect(first.items).toEqual([
      {
        id: '01990000-0000-7000-8000-000000027681',
        messageId: '01990000-0000-7000-8000-000000027679',
        kind: 'reply',
        purpose: null,
        authorSession: 'author-session',
        readerSession: 'reader-known',
        readerMachine: 'reach-machine',
        postedAt: '2026-12-09T12:00:00.000Z',
        sessionStartedAt: '2026-12-09T11:59:30.000Z',
        deliveredAt: '2026-12-09T12:00:30.000Z',
      },
    ])
    expect(first.nextCursor).not.toBeNull()

    const second = await listHostedBoardReach({
      url: fixtureUrl,
      spaceId,
      spaceIds: [spaceId, secondSpaceId],
      userId,
      since: '2026-12-09T11:00:00.000Z',
      after: decodeRecordCursor(first.nextCursor!),
      limit: 2,
    })
    expect(second.items).toHaveLength(2)
    expect(second.items[0]).toMatchObject({
      id: '01990000-0000-7000-8000-000000027683',
      purpose: null,
      readerSession: 'reader-unknown',
      readerMachine: null,
      sessionStartedAt: '2026-12-09T12:01:00.000Z',
    })
    expect(second.items[1]).toEqual({
      id: '01990000-0000-7000-8000-000000027691',
      messageId: '01990000-0000-7000-8000-000000027690',
      kind: 'reply',
      purpose: null,
      authorSession: 'author-session',
      readerSession: 'reader-multiple',
      readerMachine: 'recent-machine',
      postedAt: '2026-12-09T12:02:00.000Z',
      sessionStartedAt: '2026-12-09T12:01:30.000Z',
      deliveredAt: '2026-12-09T12:02:30.000Z',
    })
    expect(second.nextCursor).toBeNull()
    expect(bucketBoardReachDelay([...first.items, ...second.items]).byMachine).toEqual({
      'reach-machine': {
        within1Minute: 1,
        from1To10Minutes: 0,
        from10To60Minutes: 0,
        over1Hour: 0,
        undelivered: 0,
      },
      unknown: {
        within1Minute: 1,
        from1To10Minutes: 0,
        from10To60Minutes: 0,
        over1Hour: 0,
        undelivered: 0,
      },
      'recent-machine': {
        within1Minute: 1,
        from1To10Minutes: 0,
        from10To60Minutes: 0,
        over1Hour: 0,
        undelivered: 0,
      },
    })
  } finally {
    restorePool()
    await database.close()
  }
})
