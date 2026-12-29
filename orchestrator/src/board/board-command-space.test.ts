import { afterEach, beforeEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { Command } from 'commander'
import { commandSpaces, withRequestedSpace } from '../../../shared/command-space.ts'
import { gitToplevel } from '../../../shared/git.ts'
import { newRecordId } from '../../../shared/record-id.ts'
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
import { registerBoardCommands } from './board-commands.ts'
import { BOARD_HOSTED_ADOPTED_KEY } from './board-mode.ts'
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
  const visible = [owner, selected, unknown]
  const claim = (project: string, projectId?: string): HostedBoardClaim => ({
    id: newRecordId(),
    project,
    projectId,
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
  const homeClaim = claim('home claim', p)
  const teamClaim = claim('team claim', q)
  const unknownClaim = claim('unknown claim')
  const client = createMemoryRecordApiClient({
    boardChanges: visible.map((message) => ({ message, tags: [], receipts: [] })),
  })
  const writes: string[] = []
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
      return { root: visible.find((row) => row.id === id)!, replies: [] }
    },
    async listBoardClaims(_project, id) {
      return { claims: id === p ? [homeClaim] : id === q ? [teamClaim, unknownClaim] : [] }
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
      expect(report.messages.map((row: { recordId: string }) => row.recordId)).toEqual([
        selected.id,
      ])
      expect(warnings).toContain('omitted 1 board messages with unknown space')
      expect(report.messages[0].origin).not.toHaveProperty('projectId')
    },
    'board claim list': async () => {
      const report = JSON.parse(await cli(['claim', 'list']))
      expect(report.claims.map((row: { recordId: string }) => row.recordId)).toEqual([teamClaim.id])
      expect(report.claims[0]).not.toHaveProperty('projectId')
      expect(warnings).toContain('omitted 1 board claims with unknown space')
    },
    'board read': async () => {
      for (const flags of [['--claim'], []]) {
        const report = JSON.parse(await cli(['read', ...flags]))
        expect(report.notices.map((row: { id: string }) => row.id)).toEqual([selected.id])
      }
      expect(writes).toEqual([selected.id])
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
    const localClaim = newRecordId()
    const personalClaim = newRecordId()
    for (const [id, projectId] of [
      [localClaim, q],
      [personalClaim, null],
    ] as const) {
      db()
        .query(
          `INSERT INTO board_claim (record_id,project,project_record_id,subject_kind,subject_value,
             holder_kind,duration_ms,taken_at,renewed_at,lapses_at)
           VALUES (?,'board-space-team',?,'resource',?,'operator',3600000,?,?,?)`,
        )
        .run(id, projectId, id, seenAt, seenAt, new Date(Date.now() + 3600000).toISOString())
    }
    for (const [space, id] of [
      ['team', localClaim],
      ['home', personalClaim],
    ] as const) {
      const report = JSON.parse(await cli(['claim', 'list'], space))
      expect(report.claims.map((row: { recordId: string }) => row.recordId)).toEqual([id])
    }
    await expect(cli(['claim', 'list', '--project', 'board-space-home'])).rejects.toThrow(
      'retry with --space home',
    )
    membershipAvailable = false
    expect(JSON.parse(await cli(['claim', 'list'], null)).claims).toEqual([])
    membershipAvailable = true
    db()
      .query("INSERT OR REPLACE INTO schema_meta(key,value) VALUES (?,'1')")
      .run(BOARD_HOSTED_ADOPTED_KEY)
    for (const [name, argv] of Object.entries(targets))
      await expect(cli(argv), name).rejects.toThrow('retry with --space home')
    expect(writes).toEqual([])
    await expect(cli(['status', unknown.id])).rejects.toThrow(
      'could not establish the board item space',
    )
    for (const list of Object.values(lists)) await list()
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
  const row = { id: newRecordId(), created_at: '2026-12-20T12:00:00Z', author_project_id: id }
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
