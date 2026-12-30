import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { PLATFORM_NAME } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { createHostedRecordFixture, pgliteSql } from '../../test/fixtures/hosted-record.ts'
import { installRecordPool } from '../../test/fixtures/record-pool-injection.ts'
import { BOARD_BODY_MAX_CHARS } from '../board/board-policy.ts'
import { listHostedBoardChanges } from './record-board-changes.ts'
import { hostedBoardFilingFailRefusal } from './record-board-message-refusal.ts'
import * as boardMessages from './record-board-messages.ts'
import { listHostedBoardOverview } from './record-board-overview.ts'
import { hostedBoardStatus } from './record-board-receipts.ts'

test('filing-fail error is bounded and refused when secret-shaped without echoing the text', () => {
  expect(hostedBoardFilingFailRefusal('hub unavailable')).toBeNull()
  expect(hostedBoardFilingFailRefusal('   ')).toBe('filing failure error is required')
  const tooLong = 'x'.repeat(BOARD_BODY_MAX_CHARS + 1)
  const lengthRefusal = hostedBoardFilingFailRefusal(tooLong)
  expect(lengthRefusal).toBe(
    `board filing failure exceeds ${BOARD_BODY_MAX_CHARS} characters; shorten it`,
  )
  expect(lengthRefusal).not.toContain(tooLong)
  const secret = 'password=supersecretvalue'
  const secretRefusal = hostedBoardFilingFailRefusal(secret)
  expect(secretRefusal).toBe(
    'board filing failure contains secret-shaped text (assignment); remove the credential and retry',
  )
  expect(secretRefusal).not.toContain(secret)
  for (const task of [
    '--arg key=DEV-1007',
    `${PLATFORM_NAME.toLowerCase()} workflow compose fix-defect --arg key=DEV-1007 --arg branch=x`,
    'key=STO-1349 and more',
    'remedy: --arg key=DEV-2568 --arg worktree=/tmp/x',
  ])
    expect(hostedBoardFilingFailRefusal(task)).toBeNull()
  expect(hostedBoardFilingFailRefusal('api_key=ghp_123456789012345678901234567890123456')).toBe(
    'board filing failure contains secret-shaped text (assignment); remove the credential and retry',
  )
  expect(
    hostedBoardFilingFailRefusal('--arg token=ghp_123456789012345678901234567890123456 --arg x=y'),
  ).toBe(
    'board filing failure contains secret-shaped text (assignment); remove the credential and retry',
  )
  const hex = '0123456789abcdef0123456789abcdef01234567'
  expect(hostedBoardFilingFailRefusal(hex)).toBe(
    'board filing failure contains secret-shaped text (hex-run); a 32+ hex run looks like a credential; if it is a commit hash, abbreviate it to 12 characters',
  )
})

describe('hosted board message space', () => {
  const spaceId = newRecordId()
  const authorSpace = newRecordId()
  const scopeSpace = newRecordId()
  const hiddenSpace = newRecordId()
  const authorProject = newRecordId()
  const scopeProject = newRecordId()
  const hiddenProject = newRecordId()
  const userId = newRecordId()
  const url = 'postgres://board-message-space.test/record'
  const tenant = { url, userId, spaceId, spaceIds: [spaceId, authorSpace, scopeSpace] }
  const cases = [
    { id: newRecordId(), author: authorProject, scope: [scopeProject], space: authorSpace },
    {
      id: newRecordId(),
      author: null,
      scope: [hiddenProject, scopeProject, authorProject],
      space: scopeSpace,
    },
    { id: newRecordId(), author: hiddenProject, scope: [scopeProject], space: scopeSpace },
    { id: newRecordId(), author: null, scope: [], space: spaceId },
  ]
  const expected = new Map(cases.map(({ id, space }) => [id, space]))
  let database: Awaited<ReturnType<typeof createHostedRecordFixture>>
  let restorePool: (() => void) | undefined

  beforeAll(async () => {
    database = await createHostedRecordFixture({ spaceId, userId })
    await database.exec(`
      RESET ROLE;
      INSERT INTO space (id,name,slug,created_at) VALUES
        ('${authorSpace}','Author space','author-space',now()),
        ('${scopeSpace}','Scope space','scope-space',now()),
        ('${hiddenSpace}','Hidden space','hidden-space',now());
      INSERT INTO membership (id,space_id,user_id,role,permission,created_at) VALUES
        ('${newRecordId()}','${authorSpace}','${userId}','member','write',now()),
        ('${newRecordId()}','${scopeSpace}','${userId}','member','write',now());
      INSERT INTO project (id,space_id,name,key_prefixes,created_at) VALUES
        ('${authorProject}','${authorSpace}','author-project',ARRAY['AUTH'],now()),
        ('${scopeProject}','${scopeSpace}','scope-project',ARRAY['SCOPE'],now()),
        ('${hiddenProject}','${hiddenSpace}','hidden-project',ARRAY['HIDDEN'],now());
    `)
    for (const { id, author, scope } of cases) {
      await database.query(
        `
        INSERT INTO board_message
          (id,author_user_id,author_project_id,kind,purpose,audience,title,body,ack_required,
           expires_at,created_at,scope_project_ids)
        VALUES ($1,$2,$3,'notice','information','projects','Release ready','The build passed',false,
          now() + interval '1 hour',now(),$4::uuid[])
      `,
        [id, userId, author, scope],
      )
    }
    await database.query(
      `
      INSERT INTO board_receipt
        (id,message_id,reader_user_id,reader_session,audience_at_posting,delivered_at)
      VALUES ($1,$2,$3,'reader',true,now())
    `,
      [newRecordId(), cases[0]!.id, userId],
    )
    await database.exec('SET ROLE record_actor')
    restorePool = installRecordPool(url, pgliteSql(database))
  })

  afterAll(async () => {
    restorePool?.()
    if (database) await database.close()
  })

  test('thread resolves the author space, the first visible scoped space, and the request space', async () => {
    for (const { id, space } of cases) {
      const thread = await boardMessages.readHostedBoardThread({ ...tenant, id })
      expect(thread.root.spaceId).toBe(space)
    }
  })

  test('status supplies the message space alongside delivery receipts', async () => {
    const id = cases[0]!.id
    const status = await hostedBoardStatus({ ...tenant, id })
    expect(status.message.spaceId).toBe(authorSpace)
    expect(status.receipts.map((receipt) => receipt.messageId)).toEqual([id])
  })

  test('overview projects real space IDs before mapping to list entries', async () => {
    const projectMessage = boardMessages.hostedBoardMessageView
    const projected = new Map<string, unknown>()
    const view = spyOn(boardMessages, 'hostedBoardMessageView').mockImplementation(
      (row, tags, clock) => {
        projected.set(String(row.id), row.space_id)
        return projectMessage(row, tags, clock)
      },
    )
    try {
      const list = await listHostedBoardOverview(tenant)
      expect(new Set(list.messages.map(({ id }) => id))).toEqual(new Set(expected.keys()))
      expect(projected).toEqual(expected)
    } finally {
      view.mockRestore()
    }
  })

  test('changes project the same space IDs as the thread', async () => {
    const changes = await listHostedBoardChanges({ ...tenant, after: '0' })
    expect(new Map(changes.items.map(({ message }) => [message.id, message.spaceId]))).toEqual(
      expected,
    )
  })
})
