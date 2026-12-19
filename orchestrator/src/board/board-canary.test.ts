import { beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { CONFIG_HOME_ENV } from '../../../shared/config-directory.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  addProject,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import { createMemoryRecordApiClient } from '../../test/fixtures/record-api.ts'
import { db } from '../database/db.ts'
import type { HostedBoardMessage } from '../record/record-board-contract.ts'
import { BOARD_CANARY_EXPIRY_MS, postBoardCanary } from './board-canary.ts'
import { queueHostedBoardAcknowledgement } from './board-hosted-cache.ts'
import { BOARD_HOSTED_ADOPTED_KEY } from './board-mode.ts'
import { markBoardDeliveryDelivered } from './board-push-service.ts'
import { boardReachReport, renderBoardReach } from './board-reach.ts'
import { recordBoardRelayAttempt } from './board-relay-attempt-store.ts'
import { postNotice } from './board-service.ts'

const clock = Date.parse('2026-12-18T12:00:00.000Z')
const hostedEnv = {
  BOTTEGA_RECORD_API_URL: 'https://record.test',
  HOME: '/nonexistent-canary-home',
}
const localEnv = { HOME: '/nonexistent-canary-home' }

beforeEach(() => {
  db()
    .query('INSERT OR REPLACE INTO schema_meta(key,value) VALUES (?,?)')
    .run(BOARD_HOSTED_ADOPTED_KEY, '1')
})

const hostedMessage = (
  id: string,
  overrides: Partial<HostedBoardMessage> = {},
): HostedBoardMessage => ({
  id,
  kind: 'notice',
  purpose: 'request',
  threadRootId: null,
  title: 'Board canary',
  body: 'body',
  audience: 'architects:all',
  origin: {
    kind: 'architect',
    session: 'poster',
    harness: 'claude',
    project: PLATFORM_SLUG,
    runId: null,
  },
  senderTags: [{ kind: 'topic', value: 'canary' }],
  createdAt: new Date(clock).toISOString(),
  expiresAt: new Date(clock + BOARD_CANARY_EXPIRY_MS).toISOString(),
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
  authorUserId: newRecordId(),
  authorSession: 'poster',
  ackRequired: true,
  ackDeadline: null,
  ...overrides,
})

function cacheHosted(message: HostedBoardMessage): void {
  db()
    .query(
      'INSERT INTO hosted_board_message_cache(id,kind,thread_root_id,revision,payload) VALUES (?,?,?,?,?)',
    )
    .run(message.id, message.kind, message.threadRootId, message.revision, JSON.stringify(message))
  const tag = db().query(
    'INSERT INTO hosted_board_message_tag_cache(message_id,kind,value,origin) VALUES (?,?,?,?)',
  )
  for (const sender of message.senderTags) tag.run(message.id, sender.kind, sender.value, 'sender')
}

function presence(session: string, at = clock - 60_000): void {
  db()
    .query(
      `INSERT OR REPLACE INTO presence(session_id,harness,role,machine,project,cwd,current_task_key,first_seen,last_seen)
       VALUES (?,'claude-code','architect','test','canary-project','/tmp',NULL,?,?)`,
    )
    .run(session, new Date(at).toISOString(), new Date(clock).toISOString())
}

test('the canary is a platform notice to every architect that requires acknowledgement and expires', async () => {
  const checkout = gitRepository('canary-platform')
  addProject(PLATFORM_SLUG, checkout)
  let posted: Record<string, unknown> | undefined
  const result = await postBoardCanary({
    env: { CLAUDE_CODE_SESSION_ID: 'poster', ...hostedEnv },
    clock,
    destinationResolver: async () => ({ destinationSpaceId: 'space:personal' }),
    client: {
      ...createMemoryRecordApiClient(),
      postBoardMessage: async (input: { id: string }) => {
        posted = input as unknown as Record<string, unknown>
        return { ...hostedMessage(input.id), duplicateOf: null }
      },
    },
  })
  removeGitRepository(checkout)
  expect(result.recordId).toBe(posted?.id as string)
  expect(posted).toMatchObject({
    kind: 'notice',
    purpose: 'request',
    audience: 'architects:all',
    topics: ['platform', 'canary'],
    ackRequired: true,
    project: PLATFORM_SLUG,
    expiresAt: new Date(clock + 15 * 60 * 1000).toISOString(),
  })
})

test('a hook delivery acknowledges a canary and nothing else', async () => {
  db().query('DELETE FROM schema_meta WHERE key=?').run(BOARD_HOSTED_ADOPTED_KEY)
  const session = 'canary-local-reader'
  presence(session)
  const canary = postNotice(
    {
      audience: 'architects:all',
      title: 'Canary',
      body: 'Measure',
      purpose: 'request',
      ackRequired: true,
      topics: ['platform', 'canary'],
    },
    localEnv,
    clock,
  )
  const ordinary = postNotice(
    {
      audience: 'architects:all',
      title: 'Ordinary',
      body: 'Real',
      purpose: 'request',
      ackRequired: true,
    },
    {},
    clock,
  )
  const acknowledged = (id: string) =>
    (
      db()
        .query(
          'SELECT acknowledged_at a FROM board_receipt WHERE message_record_id=? AND reader_session=?',
        )
        .get(id, session) as { a: string | null } | null
    )?.a ?? null
  const deliver = (point: 'stop' | 'socket-relay', ids: string[], emission: string) =>
    markBoardDeliveryDelivered({
      session,
      ids,
      emissionId: emission,
      deliveryPoint: point,
      clock: clock + 5_000,
      env: localEnv,
    })

  await deliver('socket-relay', [String(canary.number)], 'relay-emission')
  expect(acknowledged(canary.recordId)).toBeNull()
  await deliver('stop', [String(canary.number), String(ordinary.number)], 'hook-emission')
  expect(acknowledged(canary.recordId)).toBe(new Date(clock + 5_000).toISOString())
  expect(acknowledged(ordinary.recordId)).toBeNull()
})

test('a hosted hook delivery acknowledges the cached canary receipt', async () => {
  const session = 'canary-hosted-reader'
  presence(session)
  const canary = hostedMessage(newRecordId())
  const ordinary = hostedMessage(newRecordId(), { senderTags: [] })
  cacheHosted(canary)
  cacheHosted(ordinary)
  await markBoardDeliveryDelivered({
    session,
    ids: [canary.id, ordinary.id],
    emissionId: 'hosted-hook',
    deliveryPoint: 'after-tool-call',
    clock: clock + 2_000,
    env: hostedEnv,
  })
  const receipt = (id: string) =>
    db()
      .query(
        'SELECT delivered_at d,acknowledged_at a FROM hosted_board_receipt_cache WHERE message_id=?',
      )
      .get(id) as { d: string; a: string | null }
  expect(receipt(canary.id).a).toBe(new Date(clock + 2_000).toISOString())
  expect(receipt(ordinary.id)).toMatchObject({ d: new Date(clock + 2_000).toISOString(), a: null })
})

test('reach reports canary targets apart from real traffic', async () => {
  const canary = hostedMessage(newRecordId())
  cacheHosted(canary)
  const receipt = (
    id: string,
    messageId: string,
    session: string,
    acknowledgedAt: string | null,
  ) => ({
    id,
    messageId,
    kind: 'notice',
    purpose: 'request' as const,
    authorSession: 'poster',
    readerSession: session,
    readerMachine: 'remote-machine',
    postedAt: new Date(clock).toISOString(),
    sessionStartedAt: new Date(clock - 3_600_000).toISOString(),
    deliveredAt: new Date(clock + 1_000).toISOString(),
    acknowledgedAt,
  })
  const registryEntry = (sessionId: string, status: string) => ({
    sessionId,
    messagingSocketPath: '/tmp/none.sock',
    pid: 1,
    procStart: '1',
    kind: 'interactive',
    cwd: '/tmp',
    startedAt: clock - 3_600_000,
    status,
  })
  presence('idle-local')
  const report = await boardReachReport(1, clock + 600_000, db(), {
    env: hostedEnv,
    refresh: async () => ({ status: 'success', applied: 0 }),
    canarySessions: {
      registry: [registryEntry('idle-local', 'idle'), registryEntry('absent-local', 'busy')],
      facts: { pidAlive: () => true, socketExists: () => true },
    },
    client: {
      listBoardReach: async () => ({
        items: [
          receipt('a', canary.id, 'remote-acked', new Date(clock + 20_000).toISOString()),
          receipt('b', canary.id, 'remote-silent', null),
          receipt('c', 'real-message', 'remote-acked', new Date(clock + 20_000).toISOString()),
        ],
        nextCursor: null,
      }),
    },
  })
  expect(report.deliveryDelay.receipts).toBe(1)
  expect(report.acknowledgement.receipts).toBe(1)
  const [entry] = report.canary?.canaries ?? []
  const outcome = (session: string) => entry?.targets.find((t) => t.session === session)?.outcome
  expect(outcome('remote-acked')).toEqual({ reached: true, seconds: 20 })
  expect(outcome('remote-silent')).toEqual({
    reached: false,
    cause: 'awaiting-step',
    ageSeconds: 599,
  })
  expect(outcome('absent-local')).toEqual({ reached: false, cause: 'no-presence-row' })
  expect(outcome('idle-local')).toEqual({ reached: false, cause: 'relay-off' })
  const text = renderBoardReach(report)
  expect(text).toContain('remote-acked (remote-machine): reached in 20 s')
  expect(text).toContain('absent-local: not reached, no-presence-row')
  expect(text).toContain(
    'remote-silent (remote-machine): not reached, awaiting-step (delivered 599 s ago, no acknowledgement yet)',
  )
  expect(text).toContain('relay-off 1, awaiting-step 1')
})

const registryRow = (sessionId: string, startedAt: number, status = 'busy') => ({
  sessionId,
  messagingSocketPath: '/tmp/none.sock',
  pid: 1,
  procStart: '1',
  kind: 'interactive',
  cwd: '/tmp',
  startedAt,
  status,
})

async function canaryTargets(
  canary: HostedBoardMessage,
  registry: unknown[],
  env: Record<string, string | undefined> = hostedEnv,
  receipts: Array<{ session: string; author?: boolean }> = [],
) {
  const report = await boardReachReport(1, clock + 600_000, db(), {
    env,
    refresh: async () => ({ status: 'success', applied: 0 }),
    canarySessions: {
      registry,
      facts: { pidAlive: () => true, socketExists: () => true },
    },
    client: {
      listBoardReach: async () => ({
        items: receipts.map((r, index) => ({
          id: `r${index}`,
          messageId: canary.id,
          kind: 'notice',
          purpose: 'request' as const,
          authorSession: 'poster',
          readerSession: r.session,
          readerMachine: 'remote-machine',
          postedAt: new Date(clock).toISOString(),
          sessionStartedAt: new Date(clock - 3_600_000).toISOString(),
          deliveredAt: new Date(clock + 1_000).toISOString(),
          acknowledgedAt: null,
        })),
        nextCursor: null,
      }),
    },
  })
  return report.canary?.canaries[0]?.targets ?? []
}

test('a local session whose cached receipt is acknowledged is reached in the measured seconds', async () => {
  const canary = hostedMessage(newRecordId())
  cacheHosted(canary)
  presence('acked-local')
  queueHostedBoardAcknowledgement(
    canary.id,
    'acked-local',
    true,
    new Date(clock + 30_000).toISOString(),
    db(),
  )
  const targets = await canaryTargets(canary, [registryRow('acked-local', clock - 3_600_000)])
  expect(targets.find((t) => t.session === 'acked-local')?.outcome).toEqual({
    reached: true,
    seconds: 30,
  })
})

test('a delivered local receipt held only in the cache is awaiting-step with its age', async () => {
  const canary = hostedMessage(newRecordId())
  cacheHosted(canary)
  presence('cache-local')
  db()
    .query(
      `INSERT INTO hosted_board_receipt_cache
       (record_id,message_id,reader_session,reader_run_record_id,audience_at_posting,delivered_at,acknowledged_at,pending_sync)
       VALUES (?,?,?,NULL,1,?,NULL,1)`,
    )
    .run(newRecordId(), canary.id, 'cache-local', new Date(clock + 1_000).toISOString())
  const targets = await canaryTargets(canary, [registryRow('cache-local', clock - 3_600_000)])
  expect(targets.find((t) => t.session === 'cache-local')?.outcome).toEqual({
    reached: false,
    cause: 'awaiting-step',
    ageSeconds: 599,
  })
})

test('the newest relay attempt for a reader and message decides held-by-receiver', async () => {
  const canary = hostedMessage(newRecordId())
  cacheHosted(canary)
  presence('held-local')
  const config = mkdtempSync(join(tmpdir(), 'canary-config-'))
  try {
    writeFileSync(join(config, 'machine.toml'), '[board]\nrelay = "on"\n')
    const attempt = (emissionId: string, status: 'delivered' | 'held', at: number) =>
      recordBoardRelayAttempt(
        {
          emissionId,
          readerSession: 'held-local',
          messageIds: [canary.id],
          status,
          recordedAt: new Date(at).toISOString(),
        },
        db(),
      )
    attempt('older', 'delivered', clock + 1_000)
    attempt('newer', 'held', clock + 2_000)
    const env = { ...hostedEnv, [CONFIG_HOME_ENV]: config }
    const targets = await canaryTargets(canary, [registryRow('held-local', clock - 3_600_000)], env)
    expect(targets.find((t) => t.session === 'held-local')?.outcome).toEqual({
      reached: false,
      cause: 'held-by-receiver',
    })
  } finally {
    rmSync(config, { recursive: true, force: true })
  }
})

test('a session that started after the posting and the author session are not targets', async () => {
  const canary = hostedMessage(newRecordId())
  cacheHosted(canary)
  for (const session of ['poster', 'late-local', 'early-local']) presence(session)
  const targets = await canaryTargets(
    canary,
    [
      registryRow('poster', clock - 3_600_000),
      registryRow('late-local', clock + 60_000),
      registryRow('early-local', clock - 3_600_000),
    ],
    hostedEnv,
    [{ session: 'poster' }],
  )
  expect(targets.map((t) => t.session)).toEqual(['early-local'])
})

test('an unreadable watcher record leaves a silent local session unknown rather than no-watcher', async () => {
  const canary = hostedMessage(newRecordId())
  cacheHosted(canary)
  presence('watch-local')
  const config = mkdtempSync(join(tmpdir(), 'canary-config-'))
  try {
    writeFileSync(join(config, 'machine.toml'), '[board]\nrelay = "on"\n')
    const env = { ...hostedEnv, [CONFIG_HOME_ENV]: config }
    const session = [registryRow('watch-local', clock - 3_600_000)]
    const outcome = async () =>
      (await canaryTargets(canary, session, env)).find((t) => t.session === 'watch-local')?.outcome
    expect(await outcome()).toEqual({ reached: false, cause: 'no-watcher' })
    db()
      .query('INSERT OR REPLACE INTO schema_meta(key,value) VALUES (?,?)')
      .run('board_watch_last_pull', '{not json')
    expect(await outcome()).toEqual({ reached: false, cause: 'unknown' })
  } finally {
    rmSync(config, { recursive: true, force: true })
  }
})

test('posting a canary on a local board is refused with the adoption command', async () => {
  db().query('DELETE FROM schema_meta WHERE key=?').run(BOARD_HOSTED_ADOPTED_KEY)
  await expect(postBoardCanary({ env: localEnv, clock })).rejects.toThrow(/board adopt/)
})
