import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { commandSpaces, withRequestedSpace } from '../../../shared/command-space.ts'
import { gitToplevel } from '../../../shared/git.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { withDocsMcpClient } from '../../test/fixtures/docs-mcp-client.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { db, sessionId } from '../database/db.ts'
import { projectAt, upsertProject } from '../project/projects.ts'
import { RecordApiRequestError } from '../record/record-api-client.ts'
import type { HostedBoardClaim, HostedBoardMessage } from '../record/record-board-contract.ts'
import { hostedBoardMessageView } from '../record/record-board-messages.ts'
import { boardCommandSpace, hostedBoardSpaceFilter } from './board-command-space.ts'
import { registerBoardCommands } from './board-commands.ts'
import { BOARD_HOSTED_ADOPTED_KEY } from './board-mode.ts'
import { postNotice } from './board-service.ts'
import { suggestBoardPost } from './board-suggestions.ts'

let originalUrl: string | undefined
let originalSession: string | undefined
const reader = 'board-command-space-reader'
beforeEach(() => {
  originalUrl = process.env.BOTTEGA_RECORD_API_URL
  originalSession = process.env.CLAUDE_CODE_SESSION_ID
  process.env.CLAUDE_CODE_SESSION_ID = reader
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
})
afterEach(() => {
  if (originalUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
  else process.env.BOTTEGA_RECORD_API_URL = originalUrl
  if (originalSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
  else process.env.CLAUDE_CODE_SESSION_ID = originalSession
  installRecordApiClient(null)
})

test('board commands preflight owners and claim or deliver only messages in the selected space', async () => {
  const home = newRecordId()
  const team = newRecordId()
  const p = newRecordId()
  const q = newRecordId()
  const cwd = gitToplevel(process.cwd())!
  upsertProject({ recordId: p, name: 'board-space-home', path: cwd, settings: { space: 'home' } })
  upsertProject({
    recordId: q,
    name: 'board-space-team',
    path: join(cwd, 'hub'),
    settings: { space: 'team' },
  })
  expect(projectAt(process.cwd())?.name).toBe('board-space-home')
  const run = addRun({
    agent: 'codex',
    job: 'implement',
    session: sessionId(),
    repo: 'board-space-home',
    projectRecordId: p,
  })
  const suggestion = suggestBoardPost(run, {
    title: 'Local suggestion',
    body: 'Keep this in its owner space.',
  })
  const identity = await createMemoryRecordApiClient().whoami()
  function message(title: string, revision: number, projectId?: string): HostedBoardMessage {
    return {
      id: newRecordId(),
      kind: 'notice',
      threadRootId: null,
      title,
      body: title,
      audience: `session:${reader}`,
      purpose: 'request',
      origin: {
        kind: 'architect',
        session: 'fixture-author',
        harness: 'claude',
        project: title,
        projectStored: true,
        projectId,
        runId: null,
      },
      senderTags: [],
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
      withdrawnAt: null,
      state: 'open',
      acceptedReplyId: null,
      acceptedBy: null,
      acceptedAt: null,
      noteId: null,
      notePendingError: null,
      revision: String(revision),
      scopeProjectIds: [],
      recipientUserIds: [],
      claimId: null,
      authorUserId: String(identity.user.id),
      authorSession: 'fixture-author',
      ackRequired: true,
      ackDeadline: null,
    }
  }
  const seenAt = new Date(Date.now() - 1000).toISOString()
  db()
    .query(`INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,first_seen,last_seen)
    VALUES (?,'claude','architect','fixture','board-space-home',?,?,?,?)`)
    .run(reader, p, cwd, seenAt, seenAt)
  const owner = message('Home notice', 1, p)
  const selected = message('Team notice', 2, q)
  const unknown = message('Unknown notice', 3)
  const unknownScope = newRecordId()
  const mixed = {
    ...message('Known and unknown scope', 4),
    scopeProjectIds: [q, unknownScope],
    audience: 'session:another-reader',
  }
  const unrelated = {
    ...message('Unknown notice for another reader', 5),
    audience: 'session:another-reader',
  }
  const ended = {
    ...message('Expired unknown notice', 6),
    expiresAt: seenAt,
  }
  const orphan = {
    ...message('Reply without a cached root', 7, p),
    kind: 'reply' as const,
    threadRootId: newRecordId(),
    scopeProjectIds: [q],
  }
  const crossSpaceReply = {
    ...message('Team author replies to a home notice', 8, q),
    kind: 'reply' as const,
    threadRootId: owner.id,
    audience: `session:${reader}`,
  }
  const visible = [owner, selected, unknown, mixed, unrelated, ended, orphan, crossSpaceReply]
  const claim = (project: string): HostedBoardClaim => ({
    id: newRecordId(),
    project,
    subject: { kind: 'resource', value: project },
    holder: 'fixture',
    holderSession: null,
    note: null,
    runId: null,
    takenAt: new Date().toISOString(),
    renewedAt: new Date().toISOString(),
    lapsesAt: new Date(Date.now() + 3600000).toISOString(),
    live: true,
    closedAt: null,
    closeReason: null,
    previousClaimIds: [],
    supersededByClaimId: null,
  })
  const homeClaim = claim('home claim')
  const teamClaim = claim('team claim')
  const client = createMemoryRecordApiClient({
    boardChanges: visible.map((message) => ({ message, tags: [], receipts: [] })),
  })
  const writes: string[] = []
  const hostedMutations: string[] = []
  let membershipAvailable = true
  let receiptAvailable = true
  installRecordApiClient({
    ...client,
    async whoami() {
      if (!membershipAvailable) throw new Error('unexpected membership read')
      return {
        ...identity,
        activeSpaceId: home,
        personalSpaceId: home,
        memberships: [
          { slug: 'home', space_id: home, permission: 'write' },
          { slug: 'team', space_id: team, permission: 'write' },
        ],
      }
    },
    async getBoardThread(id) {
      const message = visible.find((row) => row.id === id)!
      const rootId = message.threadRootId ?? id
      return {
        root: visible.find((row) => row.id === rootId)!,
        replies: visible.filter((row) => row.threadRootId === rootId),
      }
    },
    async getBoardStatus(id) {
      return { message: visible.find((row) => row.id === id)!, receipts: [] }
    },
    async listBoardClaims(_project, id) {
      return { claims: id === p ? [homeClaim] : id === q ? [teamClaim] : [] }
    },
    async postBoardMessage(input) {
      hostedMutations.push(input.title)
      throw new Error('unexpected hosted post')
    },
    async takeBoardClaim(input) {
      hostedMutations.push(input.project)
      throw new Error('unexpected hosted claim')
    },
    async putBoardReceipt(input, destination) {
      if (!receiptAvailable) throw new RecordApiRequestError('receipt unavailable', 'unreachable')
      writes.push(input.messageId)
      return client.putBoardReceipt(input, destination)
    },
  })
  const originalLog = console.log
  const originalError = console.error
  const output: string[] = []
  const warnings: string[] = []
  console.log = (value) => {
    output.push(String(value))
  }
  console.error = (value) => {
    warnings.push(String(value))
  }
  const cli = async (argv: string[], space: string | null = 'team') => {
    output.length = 0
    warnings.length = 0
    const program = new Command().exitOverride()
    registerBoardCommands(program)
    await withRequestedSpace(space ?? undefined, () =>
      program.parseAsync(['board', ...argv], { from: 'user' }),
    )
    return output.join('\n')
  }
  const localTargets = {
    'board suggestion post': ['suggestion', 'post', suggestion.recordId, '--audience', 'operator'],
    'board suggestion decline': ['suggestion', 'decline', suggestion.recordId],
  }
  const targets = {
    'board post': [
      'post',
      '--audience',
      'operator',
      '--title',
      'Wrong space',
      '--body',
      'Wrong space',
    ],
    'board ask': [
      'ask',
      '--audience',
      'operator',
      '--title',
      'Wrong space',
      '--body',
      'Wrong space',
    ],
    'board reply': ['reply', owner.id, '--body', 'Wrong space'],
    'board accept': ['accept', selected.id, owner.id],
    'board ack': ['ack', owner.id],
    'board file-note': ['file-note', owner.id],
    'board withdraw': ['withdraw', owner.id],
    'board status': ['status', owner.id],
    'board thread': ['thread', owner.id],
    'board claim take': ['claim', 'take', 'resource:fixture', '--project', 'board-space-home'],
    'board claim release-task': ['claim', 'release-task', 'DEV-1', '--project', 'board-space-home'],
    'board claim release': ['claim', 'release', homeClaim.id],
    'board claim renew': ['claim', 'renew', homeClaim.id],
  }
  const lists = {
    'board list': async () => {
      const report = JSON.parse(await cli(['list']))
      expect(report.messages.map((row: { recordId: string }) => row.recordId).sort()).toEqual(
        [selected.id, mixed.id].sort(),
      )
      expect(warnings).toEqual(['omitted 2 board messages with unknown space'])
      expect(report.messages[0].origin).not.toHaveProperty('projectId')
      expect(JSON.parse(await cli(['list', '--kind', 'question'])).messages).toEqual([])
      expect(warnings).toEqual([])
      expect(JSON.parse(await cli(['list', '--open'])).messages).toEqual([])
      expect(warnings).toEqual([])
      await cli(['list', '--include-ended'])
      expect(warnings).toEqual(['omitted 3 board messages with unknown space'])
    },
    'board claim list': async () => {
      const report = JSON.parse(await cli(['claim', 'list']))
      expect(report.claims.map((row: { recordId: string }) => row.recordId)).toEqual([teamClaim.id])
      expect(report.claims[0]).not.toHaveProperty('projectId')
      expect(warnings).toEqual([])
    },
    'board read': async () => {
      const claimed = JSON.parse(await cli(['read', '--claim']))
      expect(claimed.notices.map((row: { id: string }) => row.id)).toEqual([selected.id])
      expect(warnings).toEqual(['omitted 1 board messages with unknown space'])
      expect(writes).toEqual([])
      await withDocsMcpClient(async (client) => {
        const result = await client.callTool({ name: 'board_read', arguments: { space: 'team' } })
        expect(result.isError).not.toBe(true)
        const payload = JSON.parse((result.content as { text: string }[])[0]!.text)
        expect(payload.notices.map((row: { id: string }) => row.id)).toEqual([selected.id])
        expect(writes).toEqual([selected.id])
      })
      const report = JSON.parse(await cli(['read', '--all']))
      expect(report.notices.map((row: { id: string }) => row.id)).toEqual([selected.id])
      expect(warnings).toEqual(['omitted 1 board messages with unknown space'])
      expect(writes).toEqual([selected.id, selected.id])
    },
  }
  try {
    expect(
      Object.entries(commandSpaces)
        .filter(([path, use]) => path.startsWith('board ') && use === 'owner')
        .map(([path]) => path)
        .toSorted(),
    ).toEqual(
      [...Object.keys(localTargets), ...Object.keys(targets), ...Object.keys(lists)].toSorted(),
    )
    for (const [name, argv] of Object.entries(localTargets))
      await expect(cli(argv), name).rejects.toThrow('retry with --space home')
    await withDocsMcpClient(async (client) => {
      for (const [name, args] of [
        ['board_suggestion_post', { id: suggestion.recordId, audience: 'operator' }],
        ['board_suggestion_decline', { id: suggestion.recordId }],
      ] as const) {
        const result = await client.callTool({ name, arguments: { ...args, space: 'team' } })
        expect(result.isError, name).toBe(true)
        expect(JSON.stringify(result.content), name).toContain('retry with --space home')
      }
    })
    const localClaim = newRecordId()
    const personalClaim = newRecordId()
    for (const [id, projectId] of [
      [localClaim, q],
      [personalClaim, null],
    ] as const) {
      db()
        .query(
          `INSERT INTO board_claim (record_id,project,project_record_id,subject_kind,subject_value,
             holder_kind,holder_session,duration_ms,taken_at,renewed_at,lapses_at)
           VALUES (?,'board-space-team',?,'resource',?,'architect',?,3600000,?,?,?)`,
        )
        .run(
          id,
          projectId,
          id,
          reader,
          seenAt,
          seenAt,
          new Date(Date.now() + 3600000).toISOString(),
        )
    }
    for (const [space, id] of [
      ['team', localClaim],
      ['home', personalClaim],
    ] as const) {
      const report = JSON.parse(await cli(['claim', 'list'], space))
      expect(report.claims.map((row: { recordId: string }) => row.recordId)).toEqual([id])
    }
    const claimsBefore = db().query('SELECT * FROM board_claim ORDER BY record_id').all()
    for (const verb of ['renew', 'release']) {
      await expect(cli(['claim', verb, personalClaim])).rejects.toThrow('retry with --space home')
      expect(db().query('SELECT * FROM board_claim ORDER BY record_id').all()).toEqual(claimsBefore)
    }
    await expect(cli(['claim', 'list', '--project', 'board-space-home'])).rejects.toThrow(
      'retry with --space home',
    )
    membershipAvailable = false
    expect(JSON.parse(await cli(['claim', 'list'], null)).claims).toEqual([])
    await withDocsMcpClient(async (client) => {
      const result = await client.callTool({ name: 'board_claim_list' })
      expect(result.isError).not.toBe(true)
      expect(JSON.stringify(result.content)).not.toContain(personalClaim)
    })
    membershipAvailable = true
    const localSelected = postNotice(
      { audience: `session:${reader}`, title: 'Local team notice', body: 'Team notice' },
      {},
    )
    const localUnknown = postNotice(
      { audience: `session:${reader}`, title: 'Local unknown notice', body: 'Unknown notice' },
      {},
    )
    const localUnrelated = postNotice(
      { audience: 'operator', title: 'Local unreadable notice', body: 'Unrelated notice' },
      {},
    )
    for (const [message, project] of [
      [localSelected, 'board-space-team'],
      [localUnknown, 'unregistered-project'],
      [localUnrelated, 'unregistered-project'],
    ] as const) {
      db()
        .query('UPDATE board_message SET author_project=? WHERE record_id=?')
        .run(project, message.recordId)
    }
    expect(
      JSON.parse(await cli(['list'])).messages.map((row: { recordId: string }) => row.recordId),
    ).toEqual([localSelected.recordId])
    expect(warnings).toEqual(['omitted 2 board messages with unknown space'])
    expect(JSON.parse(await cli(['list', '--open'])).messages).toEqual([])
    expect(warnings).toEqual([])
    for (const flags of [['--claim'], []]) {
      expect(
        JSON.parse(await cli(['read', ...flags])).notices.map((row: { id: string }) => row.id),
      ).toEqual([String(localSelected.number)])
      expect(warnings).toEqual(['omitted 1 board messages with unknown space'])
    }
    db()
      .query("INSERT OR REPLACE INTO schema_meta(key,value) VALUES (?,'1')")
      .run(BOARD_HOSTED_ADOPTED_KEY)
    for (const [name, argv] of Object.entries(targets))
      await expect(cli(argv), name).rejects.toThrow('retry with --space home')
    const cwdBefore = process.cwd()
    try {
      process.chdir(join(cwd, 'hub'))
      expect(projectAt(process.cwd())?.recordId).toBe(q)
      await expect(
        cli(['claim', 'take', 'resource:fixture', '--project', 'board-space-team', '--run', run]),
      ).rejects.toThrow('retry with --space home')
      await withDocsMcpClient(async (client) => {
        const result = await client.callTool({
          name: 'board_claim_take',
          arguments: {
            space: 'team',
            project: 'board-space-team',
            subject: 'resource:fixture',
            run_record_id: run,
          },
        })
        expect(result.isError).toBe(true)
        expect(JSON.stringify(result.content)).toContain('retry with --space home')
      })
      expect(db().query('SELECT * FROM board_claim ORDER BY record_id').all()).toEqual(claimsBefore)
    } finally {
      process.chdir(cwdBefore)
    }
    const unregistered = mkdtempSync(join(tmpdir(), 'board-space-unregistered-'))
    const messagesBefore = db().query('SELECT * FROM board_message ORDER BY record_id').all()
    try {
      process.chdir(unregistered)
      expect(projectAt(process.cwd())).toBeNull()
      for (const argv of [targets['board post'], targets['board ask']]) {
        await expect(cli(argv)).rejects.toThrow('retry with --space home')
        expect(db().query('SELECT * FROM board_message ORDER BY record_id').all()).toEqual(
          messagesBefore,
        )
      }
    } finally {
      process.chdir(cwdBefore)
      rmSync(unregistered, { recursive: true, force: true })
    }
    await withDocsMcpClient(async (client) => {
      for (const [name, args] of [
        ['board_post', { audience: 'operator', title: 'Wrong space', body: 'Wrong space' }],
        ['board_ask', { audience: 'operator', title: 'Wrong space', body: 'Wrong space' }],
        ['board_reply', { root_id: owner.id, body: 'Wrong space' }],
        ['board_accept', { question_id: selected.id, reply_id: owner.id }],
        ['board_ack', { id: owner.id }],
        ['board_file_note', { question_id: owner.id }],
        ['board_withdraw', { id: owner.id }],
        ['board_status', { id: owner.id }],
        ['board_thread', { id: owner.id }],
        ['board_claim_take', { project: 'board-space-home', subject: 'resource:fixture' }],
        ['board_claim_release_task', { project: 'board-space-home', key: 'DEV-1' }],
        ['board_claim_renew', { id: homeClaim.id }],
        ['board_claim_release', { id: homeClaim.id }],
        ['board_claim_list', { project: 'board-space-home' }],
      ] as const) {
        const result = await client.callTool({ name, arguments: { ...args, space: 'team' } })
        expect(result.isError, name).toBe(true)
        expect(JSON.stringify(result.content), name).toContain('retry with --space home')
      }
      const claims = await client.callTool({
        name: 'board_claim_list',
        arguments: { space: 'team' },
      })
      expect(JSON.stringify(claims.content)).toContain(teamClaim.id)
      expect(JSON.stringify(claims.content)).not.toContain(homeClaim.id)
    })
    expect(hostedMutations).toEqual([])
    expect(writes).toEqual([])
    await expect(cli(['status', unknown.id])).rejects.toThrow(
      'could not establish the board item space',
    )
    expect(JSON.parse(await cli(['status', mixed.id])).message.recordId).toBe(mixed.id)
    await expect(cli(['status', mixed.id], 'home')).rejects.toThrow(
      'could not establish the board item space',
    )
    const space = await withRequestedSpace('team', boardCommandSpace)
    expect(space).toBeDefined()
    const orphanWithoutScope = { ...orphan, id: newRecordId(), scopeProjectIds: [] }
    const scope = hostedBoardSpaceFilter([orphan, orphanWithoutScope], space!)
    expect(scope.includes(orphan.id)).toBe(true)
    expect(scope.includes(orphanWithoutScope.id)).toBe(false)
    for (const list of Object.values(lists)) await list()
    const homeNotices = JSON.parse(await cli(['read', '--all'], 'home')).notices
    expect(homeNotices.map((row: { id: string }) => row.id).sort()).toEqual(
      [owner.id, crossSpaceReply.id].sort(),
    )
    const teamNotices = JSON.parse(await cli(['read', '--all'], 'team')).notices
    expect(teamNotices.map((row: { id: string }) => row.id)).toEqual([selected.id])

    const cachedReceipts = db().query('SELECT * FROM hosted_board_receipt_cache WHERE message_id=?')
    const replyReceiptsBefore = cachedReceipts.all(crossSpaceReply.id)
    const writesBefore = [...writes]
    await expect(cli(['ack', crossSpaceReply.id])).rejects.toThrow('retry with --space home')
    expect(output).toEqual([])
    expect(writes).toEqual(writesBefore)
    expect(cachedReceipts.all(crossSpaceReply.id)).toEqual(replyReceiptsBefore)
    receiptAvailable = false
    await expect(cli(['ack', selected.id])).rejects.toThrow('receipt unavailable')
    expect(
      db()
        .query(
          'SELECT acknowledged_at,pending_sync FROM hosted_board_receipt_cache WHERE message_id=?',
        )
        .get(selected.id),
    ).toEqual({ acknowledged_at: null, pending_sync: 0 })
  } finally {
    console.log = originalLog
    console.error = originalError
  }
})

test('hosted message ownership exposes a visible project UUID and distinguishes a hidden project', () => {
  const id = newRecordId()
  const row = {
    id: newRecordId(),
    space_id: newRecordId(),
    created_at: '2026-12-20T12:00:00Z',
    author_project_id: id,
  }
  expect(
    hostedBoardMessageView({ ...row, author_project_name: 'visible' }, []).origin.projectId,
  ).toBe(id)
  expect(
    hostedBoardMessageView({ ...row, author_project_name: null }, []).origin,
  ).not.toHaveProperty('projectId')
  expect(
    hostedBoardMessageView({ ...row, author_project_id: null }, []).origin.projectId,
  ).toBeNull()
})
