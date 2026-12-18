import { expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import { db } from '../database/db.ts'
import { migratedTestDatabase } from '../database/test-database.fixture.ts'
import type { HostedBoardMessage } from '../record/record-board-contract.ts'
import { BOARD_HOSTED_ADOPTED_KEY } from './board-mode.ts'
import { parseAudience } from './board-policy.ts'
import { markBoardDeliveryDelivered } from './board-push-service.ts'
import {
  BOARD_REACH_RETENTION_HOURS,
  type BoardReachRow,
  boardReachConcern,
  boardReachReport,
  countBoardReach,
  countBoardReplyReach,
  reapBoardReach,
  renderBoardReach,
} from './board-reach.ts'

test('counts replies delivered to the asker, a successor instead, and nobody', () => {
  const result = countBoardReplyReach([
    {
      messageSource: 'local',
      replyId: 'delivered',
      title: 'Delivered',
      createdAt: '2026-10-13T12:00:00.000Z',
      rootAuthorDeliveredAt: '2026-10-13T12:00:01.000Z',
      successorDeliveredAt: null,
      firstDeliveredAt: '2026-10-13T12:00:01.000Z',
    },
    {
      messageSource: 'local',
      replyId: 'successor',
      title: 'Successor',
      createdAt: '2026-10-13T12:00:00.000Z',
      rootAuthorDeliveredAt: null,
      successorDeliveredAt: '2026-10-13T12:00:03.000Z',
      firstDeliveredAt: '2026-10-13T12:00:03.000Z',
    },
    {
      messageSource: 'hosted',
      replyId: 'never',
      title: 'Never delivered',
      createdAt: '2026-10-13T12:00:00.000Z',
      rootAuthorDeliveredAt: null,
      successorDeliveredAt: null,
      firstDeliveredAt: null,
    },
  ])

  expect(result).toEqual({
    replies: 3,
    deliveredToRootAuthor: 1,
    deliveredToSuccessorInstead: 1,
    medianFirstDeliveryLatencyMs: 2_000,
    worstFirstDeliveryLatencyMs: 3_000,
    deliveredToNobody: [{ messageSource: 'hosted', replyId: 'never', title: 'Never delivered' }],
  })
})

import { postNotice } from './board-service.ts'

const row = ({
  recordId,
  messageId,
  ...input
}: Partial<BoardReachRow> & Pick<BoardReachRow, 'recordId' | 'messageId'>): BoardReachRow => ({
  recordId,
  messageSource: 'local',
  messageId,
  readerSession: 'reader',
  readerProject: 'alpha',
  deliveryPoint: 'after-tool-call',
  blockedStop: false,
  audience: 'project:alpha',
  acknowledgementRequired: false,
  postedAt: '2026-10-13T12:00:00.000Z',
  expiresAt: '2026-10-14T12:00:00.000Z',
  sessionStartedAt: '2026-10-13T11:00:00.000Z',
  postingTiming: 'after-session',
  concern: 'concerned',
  recordedAt: '2026-10-13T12:01:00.000Z',
  audienceAtPosting: true,
  successor: false,
  ...input,
})

test('counts project concern, unqualified and older pushes, and stop acknowledgement weight', () => {
  const result = countBoardReach([
    row({ recordId: newRecordId(), messageId: 'one' }),
    row({
      recordId: newRecordId(),
      messageId: 'one',
      readerProject: 'beta',
      concern: 'not-concerned',
    }),
    row({
      recordId: newRecordId(),
      messageId: 'unqualified',
      audience: 'architects',
      concern: 'unqualified',
    }),
    row({
      recordId: newRecordId(),
      messageId: 'old',
      postingTiming: 'before-session',
      postedAt: '2026-10-13T10:00:00.000Z',
    }),
    row({
      recordId: newRecordId(),
      messageId: 'blocking-info',
      deliveryPoint: 'stop',
      blockedStop: true,
    }),
    row({
      recordId: newRecordId(),
      messageId: 'blocking-ack',
      deliveryPoint: 'stop',
      blockedStop: true,
      acknowledgementRequired: true,
    }),
  ])

  expect(result).toEqual({
    messagesPushed: 5,
    pushes: 6,
    pushesByPurpose: { information: 6, request: 0, standing: 0 },
    pushesNotConcerned: 1,
    pushesUnqualified: 1,
    pushesOlderThanSession: 1,
    audienceAtPostingZero: 0,
    audienceAtPostingNull: 0,
    successorDeliveries: 0,
    stopsBlockedWithoutAcknowledgement: 1,
    worstMessages: [
      {
        messageSource: 'local',
        messageId: 'one',
        audience: 'project:alpha',
        pushes: 2,
        pushesNotConcerned: 1,
        pushesUnqualified: 0,
        pushesOlderThanSession: 0,
        stopsBlocked: 0,
        pushesNotShownToConcernReader: 1,
        readerProjects: ['alpha', 'beta'],
      },
      {
        messageSource: 'local',
        messageId: 'unqualified',
        audience: 'architects',
        pushes: 1,
        pushesNotConcerned: 0,
        pushesUnqualified: 1,
        pushesOlderThanSession: 0,
        stopsBlocked: 0,
        pushesNotShownToConcernReader: 1,
        readerProjects: ['alpha'],
      },
    ],
  })
  expect(
    countBoardReach([
      row({
        recordId: newRecordId(),
        messageId: 'info',
        blockedStop: true,
        acknowledgementRequired: false,
      }),
    ]).stopsBlockedWithoutAcknowledgement,
  ).toBe(1)
  expect(
    countBoardReach([
      row({
        recordId: newRecordId(),
        messageId: 'ack',
        blockedStop: true,
        acknowledgementRequired: true,
      }),
    ]).stopsBlockedWithoutAcknowledgement,
  ).toBe(0)
  expect(
    countBoardReach([
      row({ recordId: newRecordId(), messageId: 'zero', audienceAtPosting: false }),
      row({ recordId: newRecordId(), messageId: 'unset', audienceAtPosting: null }),
      row({
        recordId: newRecordId(),
        messageId: 'succ',
        audienceAtPosting: false,
        successor: true,
      }),
    ]),
  ).toMatchObject({
    audienceAtPostingZero: 2,
    audienceAtPostingNull: 1,
    successorDeliveries: 1,
  })
})

test('an empty reach window has no pushes or worst messages', () => {
  const totals = countBoardReach([])
  expect(totals).toEqual({
    messagesPushed: 0,
    pushes: 0,
    pushesByPurpose: { information: 0, request: 0, standing: 0 },
    pushesNotConcerned: 0,
    pushesUnqualified: 0,
    pushesOlderThanSession: 0,
    audienceAtPostingZero: 0,
    audienceAtPostingNull: 0,
    successorDeliveries: 0,
    stopsBlockedWithoutAcknowledgement: 0,
    worstMessages: [],
  })
  expect(
    renderBoardReach({
      windowHours: 24,
      windowStart: '2026-10-12T12:00:00.000Z',
      coveredFrom: '2026-10-13T12:00:00.000Z',
      coveredTo: '2026-10-13T13:00:00.000Z',
      partial: true,
      recordingStartedAt: '2026-10-13T12:00:00.000Z',
      recordingFailures: 2,
      relayAttempts: {
        delivered: 0,
        held: 0,
        denied: 0,
        expired: 0,
        'no-status': 0,
        'socket-error': 0,
      },
      totals: {
        ...totals,
        worstMessages: totals.worstMessages.map((message) => ({
          ...message,
          title: null,
        })),
      },
      replies: {
        replies: 0,
        deliveredToRootAuthor: 0,
        deliveredToSuccessorInstead: 0,
        medianFirstDeliveryLatencyMs: null,
        worstFirstDeliveryLatencyMs: null,
        deliveredToNobody: [],
        rows: [],
      },
      deliveryDelay: {
        receipts: 0,
        excludedStanding: 0,
        excludedOwn: 0,
        byKind: {},
        byMachine: {},
        thisMachinePushes: {
          pushes: 0,
          excludedStanding: 0,
          byDeliveryPoint: {},
        },
      },
      acknowledgement: { receipts: 0, excludedStanding: 0, excludedOwn: 0, byMachine: {} },
      canary: null,
      rows: [],
    }),
  ).toBe(
    'Covered 2026-10-13T12:00:00.000Z to 2026-10-13T13:00:00.000Z (partial window). Recording failures: 2.\nRelay attempts: delivered 0, held 0, denied 0, expired 0, no-status 0, socket-error 0\nNo board pushes recorded in this window. Recording has existed since 2026-10-13T12:00:00.000Z.\nReply delivery:\nReplies with a session-authored root: 0\nDelivered to the root author: 0\nDelivered to a successor instead: 0\nFirst-delivery latency: median none, worst none\nReplies delivered to nobody: 0\nDelivery delay:\nReceipts measured: 0; excluded standing: 0; excluded reader-owned: 0\nBy message kind:\nBy reader machine:\nBy delivery point (this machine pushes):\nPushes measured: 0; excluded standing: 0\nTime to acknowledgement:\nReceipts measured: 0; excluded standing: 0; excluded reader-owned: 0\nBy reader machine:\nCanary:\nCanary results come from the hosted board; this board is local.',
  )
})

test('reach report counts relay attempts inside its hour window', async () => {
  const database = migratedTestDatabase()
  const clock = Date.parse('2026-10-13T13:00:00.000Z')
  const insert = database.query(
    `INSERT INTO board_relay_attempt
     (record_id,emission_id,reader_session,message_source,message_record_id,status,recorded_at)
     VALUES (?,?,?,?,?,?,?)`,
  )
  for (const [status, recordedAt] of [
    ['delivered', clock - 1_000],
    ['held', clock - 2_000],
    ['held', clock - 3_000],
    ['denied', clock - 60 * 60 * 1_000 - 1],
  ] as const)
    insert.run(
      newRecordId(),
      newRecordId(),
      'reader',
      'hosted',
      newRecordId(),
      status,
      new Date(recordedAt).toISOString(),
    )

  const report = await boardReachReport(1, clock, database)

  expect(report.relayAttempts).toEqual({
    delivered: 1,
    held: 2,
    denied: 0,
    expired: 0,
    'no-status': 0,
    'socket-error': 0,
  })
  expect(renderBoardReach(report)).toContain(
    'Relay attempts: delivered 1, held 2, denied 0, expired 0, no-status 0, socket-error 0',
  )
  database.close()
})

test('reach report includes delivered and never-delivered reply rows', async () => {
  const clock = Date.parse('2026-10-13T12:00:00.000Z')
  const rootId = newRecordId()
  const deliveredId = newRecordId()
  const neverId = newRecordId()
  const rootAuthorReplyId = newRecordId()
  const insert = db().query(
    `INSERT INTO board_message
     (record_id,number,kind,author_kind,author_session,audience,title,body,ack_required,expires_at,
      created_at,thread_root_record_id)
     VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM board_message),?,?,?,?,?,?,?, ?,?,?)`,
  )
  insert.run(
    rootId,
    'question',
    'architect',
    'reach-root-author',
    'operator',
    'Measured replies',
    'Root body',
    0,
    new Date(clock + 60_000).toISOString(),
    new Date(clock).toISOString(),
    null,
  )
  for (const [id, body, createdAt] of [
    [deliveredId, 'Delivered body', clock + 1_000],
    [neverId, 'Never body', clock + 2_000],
  ] as const)
    insert.run(
      id,
      'reply',
      'architect',
      'reach-replier',
      null,
      null,
      body,
      0,
      null,
      new Date(createdAt).toISOString(),
      rootId,
    )
  insert.run(
    rootAuthorReplyId,
    'reply',
    'architect',
    'reach-root-author',
    null,
    null,
    'Root author follow-up',
    0,
    null,
    new Date(clock + 2_500).toISOString(),
    rootId,
  )
  db()
    .query(
      `INSERT INTO board_receipt
       (record_id,message_record_id,reader_session,audience_at_posting,delivered_at)
       VALUES (?,?,?,?,?)`,
    )
    .run(newRecordId(), deliveredId, 'reach-root-author', 1, new Date(clock + 3_000).toISOString())

  const replies = (await boardReachReport(1, clock + 4_000, db())).replies
  expect(replies).toMatchObject({
    replies: 2,
    deliveredToRootAuthor: 1,
    deliveredToNobody: [{ messageSource: 'local', replyId: neverId, title: 'Measured replies' }],
  })
  expect(replies.rows.map((reply) => reply.replyId)).toEqual([deliveredId, neverId])
})

test('hosted reply reach distinguishes sessions belonging to the same author user', async () => {
  const clock = Date.parse('2026-10-13T14:00:00.000Z')
  db()
    .query('INSERT OR REPLACE INTO schema_meta(key,value) VALUES (?,?)')
    .run(BOARD_HOSTED_ADOPTED_KEY, '1')
  const rootId = newRecordId()
  const deliveredId = newRecordId()
  const neverId = newRecordId()
  const rootAuthorReplyId = newRecordId()
  const rootUserId = newRecordId()
  const hosted = (id: string, overrides: Partial<HostedBoardMessage> = {}): HostedBoardMessage => ({
    id,
    kind: 'question',
    threadRootId: null,
    title: 'Hosted measured replies',
    body: 'Hosted body',
    audience: 'operator',
    origin: {
      kind: 'architect',
      session: 'hosted-root-author',
      harness: 'claude',
      project: 'alpha',
      runId: null,
    },
    senderTags: [],
    createdAt: new Date(clock).toISOString(),
    expiresAt: new Date(clock + 60_000).toISOString(),
    withdrawnAt: null,
    state: 'open',
    acceptedReplyId: null,
    acceptedBy: null,
    acceptedAt: null,
    noteId: null,
    notePendingError: null,
    revision: '1',
    scopeProjectIds: [],
    recipientUserIds: [],
    claimId: null,
    authorUserId: rootUserId,
    authorSession: 'hosted-root-author',
    ackRequired: false,
    ackDeadline: null,
    ...overrides,
  })
  const root = hosted(rootId, { authorSession: null })
  const messages = [
    root,
    hosted(deliveredId, {
      kind: 'reply',
      threadRootId: rootId,
      title: null,
      audience: null,
      authorUserId: rootUserId,
      authorSession: null,
      origin: { ...root.origin, session: 'hosted-replier' },
      createdAt: new Date(clock + 1_000).toISOString(),
      expiresAt: null,
      state: null,
    }),
    hosted(neverId, {
      kind: 'reply',
      threadRootId: rootId,
      title: null,
      audience: null,
      authorUserId: newRecordId(),
      authorSession: 'hosted-other-replier',
      createdAt: new Date(clock + 2_000).toISOString(),
      expiresAt: null,
      state: null,
    }),
    hosted(rootAuthorReplyId, {
      kind: 'reply',
      threadRootId: rootId,
      title: null,
      audience: null,
      authorSession: null,
      createdAt: new Date(clock + 2_500).toISOString(),
      expiresAt: null,
      state: null,
    }),
  ]
  const insertMessage = db().query(
    'INSERT INTO hosted_board_message_cache(id,kind,thread_root_id,revision,payload) VALUES (?,?,?,?,?)',
  )
  for (const message of messages)
    insertMessage.run(
      message.id,
      message.kind,
      message.threadRootId,
      message.revision,
      JSON.stringify(message),
    )
  db()
    .query(
      `INSERT INTO hosted_board_receipt_cache
       (record_id,message_id,reader_session,audience_at_posting,delivered_at,successor)
       VALUES (?,?,?,?,?,0)`,
    )
    .run(newRecordId(), deliveredId, 'hosted-root-author', 1, new Date(clock + 3_000).toISOString())

  const replies = (
    await boardReachReport(1, clock + 4_000, db(), {
      env: { BOTTEGA_RECORD_API_URL: 'https://record.test' },
      refresh: async () => ({ status: 'success', applied: 0 }),
      client: {
        listBoardReach: async () => ({ items: [], nextCursor: null }),
      },
    })
  ).replies
  expect(replies).toMatchObject({
    replies: 2,
    deliveredToRootAuthor: 1,
    deliveredToNobody: [
      { messageSource: 'hosted', replyId: neverId, title: 'Hosted measured replies' },
    ],
  })
  expect(replies.rows.map((reply) => reply.replyId)).toEqual([deliveredId, neverId])
})

test('hosted reach report carries acknowledgement by reader machine and renders it', async () => {
  const clock = Date.parse('2026-12-09T13:00:00.000Z')
  db()
    .query('INSERT OR REPLACE INTO schema_meta(key,value) VALUES (?,?)')
    .run(BOARD_HOSTED_ADOPTED_KEY, '1')
  const base = {
    messageId: 'm',
    kind: 'notice',
    purpose: 'request' as const,
    authorSession: 'author',
    readerSession: 'reader',
    readerMachine: 'machine-a',
    postedAt: '2026-12-09T12:00:00.000Z',
    sessionStartedAt: '2026-12-09T11:00:00.000Z',
    deliveredAt: '2026-12-09T12:00:05.000Z',
  }
  const report = await boardReachReport(2, clock, db(), {
    env: { BOTTEGA_RECORD_API_URL: 'https://record.test' },
    refresh: async () => ({ status: 'success', applied: 0 }),
    client: {
      listBoardReach: async () => ({
        items: [
          { ...base, id: 'a', acknowledgedAt: '2026-12-09T12:00:30.000Z' },
          { ...base, id: 'b', acknowledgedAt: null },
        ],
        nextCursor: null,
      }),
    },
  })
  expect(report.acknowledgement.byMachine['machine-a']).toMatchObject({
    within1Minute: 1,
    notAcknowledged: 1,
  })
  expect(JSON.parse(JSON.stringify(report)).acknowledgement.receipts).toBe(2)
  expect(renderBoardReach(report)).toContain(
    'Time to acknowledgement:\nReceipts measured: 2; excluded standing: 0; excluded reader-owned: 0\nBy reader machine:\nmachine-a: <=1 min 1, 1-2 min 0, 2-10 min 0, 10-60 min 0, >1 h 0, not acknowledged 1',
  )
})

test('an unqualified message reports every way its pushes failed to show concern', () => {
  const result = countBoardReach([
    row({
      recordId: newRecordId(),
      messageId: 'plain-architects',
      audience: 'architects',
      readerProject: 'beta',
      concern: 'unqualified',
      postingTiming: 'before-session',
    }),
    row({
      recordId: newRecordId(),
      messageId: 'plain-architects',
      audience: 'architects',
      readerProject: 'alpha',
      concern: 'unqualified',
      deliveryPoint: 'stop',
      blockedStop: true,
    }),
  ])

  expect(result.pushesUnqualified).toBe(2)
  expect(result.worstMessages).toEqual([
    {
      messageSource: 'local',
      messageId: 'plain-architects',
      audience: 'architects',
      pushes: 2,
      pushesNotConcerned: 0,
      pushesUnqualified: 2,
      pushesOlderThanSession: 1,
      stopsBlocked: 1,
      pushesNotShownToConcernReader: 2,
      readerProjects: ['alpha', 'beta'],
    },
  ])
})

test('rendering identifies a removed message by id alone', async () => {
  const clock = Date.parse('2026-10-13T13:00:00.000Z')
  const session = 'removed-message-reader'
  db()
    .query(
      `INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,first_seen,last_seen)
     VALUES (?,'claude-code','architect','test','alpha',(SELECT record_id FROM project WHERE name='alpha'),'/tmp',NULL,?,?)`,
    )
    .run(session, new Date(clock - 1_000).toISOString(), new Date(clock).toISOString())
  const posted = postNotice(
    { audience: 'architects:all', title: 'Soon gone', body: 'body' },
    {},
    clock,
  )
  await markBoardDeliveryDelivered({
    session,
    ids: [String(posted.number)],
    emissionId: 'removed-emission',
    deliveryPoint: 'after-tool-call',
    clock: clock + 1,
  })
  expect(renderBoardReach(await boardReachReport(1, clock + 2, db()))).toContain(
    `${posted.recordId} — Soon gone [architects:all]`,
  )
  db().query('DELETE FROM board_message WHERE record_id=?').run(posted.recordId)
  expect(renderBoardReach(await boardReachReport(1, clock + 2, db()))).toContain(
    `${posted.recordId} [architects:all]: 1 not shown to concern`,
  )
})

test('the pure concern classifier covers every audience form', () => {
  const classify = (
    audience: string,
    session = 'reader',
    project = 'alpha',
    taskProject: string | null = null,
  ) => boardReachConcern(parseAudience(audience), session, project, taskProject)
  expect(classify('operator')).toBe('unqualified')
  expect(classify('architects')).toBe('unqualified')
  expect(boardReachConcern(parseAudience('architects'), 'reader', 'alpha', null, 'alpha')).toBe(
    'concerned',
  )
  expect(boardReachConcern(parseAudience('architects'), 'reader', 'beta', null, 'alpha')).toBe(
    'not-concerned',
  )
  expect(classify('architects:all')).toBe('unqualified')
  expect(classify('architects:alpha')).toBe('concerned')
  expect(classify('spaces')).toBe('unqualified')
  expect(classify('project:alpha')).toBe('concerned')
  expect(classify('project:beta')).toBe('not-concerned')
  expect(classify('workers:alpha')).toBe('concerned')
  expect(classify('task:DEV-1', 'reader', 'alpha', 'alpha')).toBe('concerned')
  expect(classify('task:DEV-1', 'reader', 'alpha', 'beta')).toBe('not-concerned')
  expect(classify('task:DEV-1')).toBe('unqualified')
  expect(classify('run:7', 'run:7')).toBe('concerned')
  expect(classify('run:7')).toBe('not-concerned')
  expect(classify('machine:test')).toBe('unqualified')
  expect(classify('session:reader')).toBe('concerned')
  expect(classify('session:other')).toBe('not-concerned')
})

test('a reach recording failure does not prevent delivery stamping', async () => {
  const clock = Date.parse('2026-10-13T13:00:00.000Z')
  const session = 'recording-failure-reader'
  db()
    .query(
      `INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,first_seen,last_seen)
       VALUES (?,'claude-code','architect','test','reach-project',(SELECT record_id FROM project WHERE name='reach-project'),'/tmp',NULL,?,?)`,
    )
    .run(session, new Date(clock - 1_000).toISOString(), new Date(clock).toISOString())
  const posted = postNotice(
    { audience: `session:${session}`, title: 'Still deliver', body: 'Recording is secondary' },
    {},
    clock,
  )

  db().exec(`CREATE TRIGGER fail_reach BEFORE INSERT ON board_reach_delivery
    BEGIN SELECT RAISE(ABORT, 'injected reach recorder failure'); END`)
  await markBoardDeliveryDelivered({
    session,
    ids: [String(posted.number)],
    emissionId: 'failed-emission',
    deliveryPoint: 'after-tool-call',
    clock: clock + 1,
  })

  expect(
    db()
      .query(
        'SELECT delivered_at FROM board_receipt WHERE message_record_id=? AND reader_session=?',
      )
      .get(posted.recordId, session),
  ).toEqual({ delivered_at: new Date(clock + 1).toISOString() })
  expect(db().query('SELECT COUNT(*) count FROM board_reach_recording_failure').get()).toEqual({
    count: 1,
  })
})

test('delivery records its point and the reader project in the reach window', async () => {
  const clock = Date.parse('2026-10-13T13:10:00.000Z')
  const session = 'recorded-reach-reader'
  db()
    .query(
      `INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,first_seen,last_seen)
       VALUES (?,'claude-code','architect','test','reach-project',(SELECT record_id FROM project WHERE name='reach-project'),'/tmp',NULL,?,?)`,
    )
    .run(session, new Date(clock - 1_000).toISOString(), new Date(clock).toISOString())
  const posted = postNotice(
    {
      audience: 'project:reach-project',
      title: 'Measured',
      body: 'A measured push',
      purpose: 'request',
    },
    {},
    clock,
  )

  await markBoardDeliveryDelivered({
    session,
    ids: [String(posted.number)],
    emissionId: 'measured-emission',
    deliveryPoint: 'stop',
    blockedStop: true,
    clock: clock + 1,
  })

  const report = await boardReachReport(1, clock + 2, db())
  const measured = report.rows.find((delivery) => delivery.messageId === String(posted.recordId))
  expect(measured).toMatchObject({
    readerSession: session,
    readerProject: 'reach-project',
    deliveryPoint: 'stop',
    blockedStop: true,
    audience: 'project:reach-project',
    acknowledgementRequired: false,
    purpose: 'request',
    postingTiming: 'after-session',
    concern: 'concerned',
  })
  expect(report.deliveryDelay.thisMachinePushes).toEqual({
    pushes: 1,
    excludedStanding: 0,
    byDeliveryPoint: {
      stop: {
        within1Minute: 1,
        from1To2Minutes: 0,
        from2To10Minutes: 0,
        from1To10Minutes: 0,
        from10To60Minutes: 0,
        over1Hour: 0,
        undelivered: 0,
      },
    },
  })
  expect(renderBoardReach(report)).toContain('By delivery point (this machine pushes):')
  expect(renderBoardReach(report)).toContain(
    'stop: <=1 min 1, 1-2 min 0, 2-10 min 0, 10-60 min 0, >1 h 0, undelivered 0',
  )
})

test('hosted delivery of a machine notice records reach without preparation failures', async () => {
  const clock = Date.parse('2026-10-13T13:20:00.000Z')
  const session = 'hosted-machine-reach-reader'
  const env = { BOTTEGA_RECORD_API_URL: 'https://record.test' }
  db()
    .query('INSERT OR REPLACE INTO schema_meta(key,value) VALUES (?,?)')
    .run(BOARD_HOSTED_ADOPTED_KEY, '1')
  db()
    .query(
      `INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,first_seen,last_seen)
       VALUES (?,'claude-code','architect','test','reach-project',(SELECT record_id FROM project WHERE name='reach-project'),'/tmp',NULL,?,?)`,
    )
    .run(session, new Date(clock - 1_000).toISOString(), new Date(clock).toISOString())
  const posted = postNotice(
    { audience: 'machine:test', title: 'Machine reach', body: 'Record this local push.' },
    env,
    clock,
  )
  const previousUrl = process.env.BOTTEGA_RECORD_API_URL
  process.env.BOTTEGA_RECORD_API_URL = env.BOTTEGA_RECORD_API_URL
  try {
    await markBoardDeliveryDelivered({
      session,
      ids: [String(posted.number)],
      emissionId: 'hosted-machine-emission',
      deliveryPoint: 'after-tool-call',
      clock: clock + 1,
      env,
    })
  } finally {
    if (previousUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
    else process.env.BOTTEGA_RECORD_API_URL = previousUrl
  }

  expect(db().query('SELECT COUNT(*) count FROM board_reach_delivery').get()).toEqual({ count: 1 })
  expect(db().query('SELECT COUNT(*) count FROM board_reach_recording_failure').get()).toEqual({
    count: 0,
  })
})

test('an emission retry records once while a later reminder records twice', async () => {
  const clock = Date.parse('2026-10-13T14:00:00.000Z')
  const session = 'emission-reader'
  db()
    .query(
      `INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,first_seen,last_seen)
     VALUES (?,'claude-code','architect','test','alpha',(SELECT record_id FROM project WHERE name='alpha'),'/tmp',NULL,?,?)`,
    )
    .run(session, new Date(clock - 1_000).toISOString(), new Date(clock).toISOString())
  const posted = postNotice(
    {
      audience: `session:${session}`,
      title: 'Reminder',
      body: 'Acknowledge',
      ackRequired: true,
      purpose: 'request',
    },
    {},
    clock,
  )
  const stamp = (emissionId: string, at: number) =>
    markBoardDeliveryDelivered({
      session,
      ids: [String(posted.number)],
      emissionId,
      deliveryPoint: 'after-tool-call',
      clock: at,
    })
  await stamp('same-emission', clock + 1)
  await stamp('same-emission', clock + 2)
  expect(db().query('SELECT COUNT(*) count FROM board_reach_delivery').get()).toEqual({ count: 1 })
  expect(db().query('SELECT COUNT(*) count FROM board_reach_recording_failure').get()).toEqual({
    count: 0,
  })
  await stamp('later-reminder', clock + 3)
  expect(db().query('SELECT COUNT(*) count FROM board_reach_delivery').get()).toEqual({ count: 2 })
})

test('reach reports pushes with audience_at_posting 0 separately', async () => {
  const clock = Date.parse('2026-10-13T16:00:00.000Z')
  const session = 'late-join-reader'
  const posted = postNotice(
    {
      audience: 'architects:all',
      title: 'Missed',
      body: 'Catch up.',
      purpose: 'request',
    },
    {},
    clock,
  )
  db()
    .query(
      `INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,first_seen,last_seen)
       VALUES (?,'claude-code','architect','test','alpha',(SELECT record_id FROM project WHERE name='alpha'),'/tmp',NULL,?,?)`,
    )
    .run(session, new Date(clock - 60_000).toISOString(), new Date(clock + 1).toISOString())
  await markBoardDeliveryDelivered({
    session,
    ids: [String(posted.number)],
    emissionId: 'late-join-emission',
    deliveryPoint: 'after-tool-call',
    clock: clock + 1,
  })
  const report = await boardReachReport(1, clock + 2, db())
  expect(report.totals.audienceAtPostingZero).toBe(1)
  expect(report.totals.audienceAtPostingNull).toBe(0)
  expect(report.totals.successorDeliveries).toBe(0)
  expect(
    report.rows.find((row) => row.messageId === String(posted.recordId))?.audienceAtPosting,
  ).toBe(false)
  expect(renderBoardReach(report)).toContain('Pushes with audience_at_posting 0: 1')
  expect(renderBoardReach(report)).toContain('Pushes with audience_at_posting unset: 0')
  expect(renderBoardReach(report)).toContain('Successor deliveries: 0')
  db().query('UPDATE board_receipt SET successor=1 WHERE reader_session=?').run(session)
  const successorReport = await boardReachReport(1, clock + 2, db())
  expect(successorReport.totals.successorDeliveries).toBe(1)
  expect(
    successorReport.rows.find((row) => row.messageId === String(posted.recordId))?.successor,
  ).toBe(true)
  expect(renderBoardReach(successorReport)).toContain('Successor deliveries: 1')
})

test('reach retention leaves recent rows and failures in place', () => {
  const now = Date.parse('2026-10-13T15:00:00.000Z')
  const old = new Date(now - (BOARD_REACH_RETENTION_HOURS + 1) * 60 * 60 * 1_000).toISOString()
  const recent = new Date(now - 60 * 60 * 1_000).toISOString()
  db()
    .query('INSERT INTO board_reach_recording_failure(recorded_at,record_id) VALUES (?,?),(?,?)')
    .run(old, newRecordId(), recent, newRecordId())
  reapBoardReach(now, db())
  expect(db().query('SELECT recorded_at FROM board_reach_recording_failure').all()).toEqual([
    { recorded_at: recent },
  ])
})
