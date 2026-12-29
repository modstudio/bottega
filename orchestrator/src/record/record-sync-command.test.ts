import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import { createMemoryRecordApiClient } from '../../test/fixtures/record-api.ts'
import { BOARD_HOSTED_ADOPTED_KEY } from '../board/board-mode.ts'
import { db } from '../database/db.ts'
import type { ListedSshHost } from '../ssh/ssh-list.ts'
import { bestEffortRefreshSshFiles, refreshSshFiles } from '../ssh/ssh-refresh.ts'
import {
  blockedOutboxLines,
  projectRegisterLines,
  quarantinedOutboxLines,
  quarantinedParentHeldLines,
  readOnlyDeferredLines,
  routingPoolLine,
  syncCommand,
  waitingOnUnregisteredLines,
} from './record-sync-command.ts'

test('sync reports each row held by destination routing', async () => {
  const output: string[] = []
  await syncCommand(
    { backfill: false },
    { log: (line) => output.push(line) },
    {
      sync: async () =>
        ({
          configured: true,
          pushed: 0,
          failed: 0,
          pending: 1,
          quarantined: [],
          blocked: [],
          routingHeld: [
            { id: 17, kind: 'run', reason: 'project example has no declared record space' },
          ],
        }) as never,
      boardAdoption: { database: db(), hostedConfigured: () => false, signedIn: () => false },
    },
  )

  expect(output).toContain('held orch:17\trun\tproject example has no declared record space')
})

test('sync reports retired direct-write outbox rows', async () => {
  const output: string[] = []
  await syncCommand(
    { backfill: false },
    { log: (line) => output.push(line) },
    {
      sync: async () =>
        ({
          configured: true,
          pushed: 0,
          failed: 0,
          pending: 0,
          retired: 2,
          quarantined: [],
          blocked: [],
        }) as never,
      boardAdoption: { database: db(), hostedConfigured: () => false, signedIn: () => false },
    },
  )

  expect(output).toContain('retired 2 direct-write outbox rows')
})

test('sync reports superseded quarantined outbox rows separately', async () => {
  const output: string[] = []
  await syncCommand(
    { backfill: false },
    { log: (line) => output.push(line) },
    {
      sync: async () =>
        ({
          configured: true,
          pushed: 0,
          failed: 0,
          pending: 0,
          retired: 2,
          superseded: 3,
          quarantined: [],
          blocked: [],
        }) as never,
      boardAdoption: { database: db(), hostedConfigured: () => false, signedIn: () => false },
    },
  )

  expect(output).toContain('retired 2 direct-write outbox rows')
  expect(output).toContain('retired 3 superseded quarantined outbox rows')
})

test('sync reports each row deferred by a pending parent', async () => {
  const output: string[] = []
  await syncCommand(
    { backfill: false },
    { log: (line) => output.push(line) },
    {
      sync: async () =>
        ({
          configured: true,
          pushed: 0,
          failed: 0,
          pending: 1,
          quarantined: [],
          blocked: [],
          parentDeferred: [
            {
              id: 23,
              kind: 'contention',
              cause: 'live-run',
              reason: 'waits for run run-1, which is still running',
            },
          ],
        }) as never,
      boardAdoption: { database: db(), hostedConfigured: () => false, signedIn: () => false },
    },
  )

  expect(output).toContain('held orch:23\tcontention\twaits for run run-1, which is still running')
})

test('sync adopts a zero-candidate local board with the configured record client', async () => {
  const output: string[] = []
  const baseClient = createMemoryRecordApiClient()
  await syncCommand(
    { backfill: false },
    { log: (line) => output.push(line) },
    {
      sync: async () =>
        ({
          configured: true,
          pushed: 0,
          failed: 0,
          pending: 0,
          quarantined: [],
          blocked: [],
        }) as never,
      boardAdoption: {
        database: db(),
        client: {
          ...baseClient,
          whoami: async () => ({}) as never,
          listBoardChanges: async () => ({
            userId: '01990000-0000-7000-8000-000000000001',
            items: [],
            highestRevision: null,
          }),
        },
        hostedConfigured: () => true,
        signedIn: () => true,
      },
    },
  )

  expect(
    db()
      .query<{ value: string }, [string]>('SELECT value FROM schema_meta WHERE key=?')
      .get(BOARD_HOSTED_ADOPTED_KEY),
  ).toEqual({ value: '1' })
  expect(output).toContain('board now uses the hosted record')
})

test('sync presentation names each quarantined row with its kind and error', () => {
  expect(
    quarantinedOutboxLines([
      {
        id: 28138,
        kind: 'score',
        recordId: 'record-id',
        error: "failure kind 'context' is not evidence",
        attempts: 149,
        quarantinedAt: '2026-09-28T00:00:00.000Z',
      },
    ]),
  ).toEqual(["quarantined 28138\tscore\tfailure kind 'context' is not evidence"])
})

test('sync presentation names a quarantined parent and its waiting rows', () => {
  expect(
    quarantinedParentHeldLines([
      { id: 48, kind: 'run', quarantinedAt: '2026-10-24T12:00:00.000Z', rows: 3 },
    ]),
  ).toEqual([
    `held: orch:48 run is quarantined at 2026-10-24T12:00:00.000Z; 3 rows wait on it; retry it with ${PLATFORM_SLUG} record outbox retry orch:48, or retire it with ${PLATFORM_SLUG} record outbox retire orch:48 --reason <text>`,
  ])
})

test('sync presentation names a row blocked by its retired parent', () => {
  expect(
    blockedOutboxLines([
      { id: 29153, kind: 'question', parentRecordId: '01990000-0000-7000-8000-parent' },
    ]),
  ).toEqual(['blocked 29153\tquestion\tretired parent 01990000-0000-7000-8000-parent'])
})

test('sync presentation names the command to clear a row blocked by a never-sent run', () => {
  expect(
    blockedOutboxLines([
      {
        id: 29153,
        kind: 'score',
        parentRecordId: 'run-1',
        cause: 'run-never-sent',
        reason: 'run run-1 is never sent to the hosted record',
      },
    ]),
  ).toEqual([
    `blocked 29153\tscore\trun run-1 is never sent to the hosted record; run ${PLATFORM_SLUG} record outbox retire orch:29153 --reason <text>`,
  ])
})

test('sync presentation reports read-only deferred rows by space', () => {
  // Production break watched: omit read-only deferred rows from sync presentation.
  expect(readOnlyDeferredLines([{ spaceId: 'space-a', rows: 2 }])).toEqual([
    'deferred 2\tread-only space space-a',
  ])
})

test('sync presentation reports routing pool fill progress and completion', () => {
  expect(routingPoolLine({ added: 500, updated: 0, caughtUp: false })).toBe(
    'routing pool: 500 added, 0 updated, filling',
  )
  expect(routingPoolLine({ added: 3, updated: 1, caughtUp: true })).toBe(
    'routing pool: 3 added, 1 updated, caught up',
  )
})

test('sync presentation reports project register counts and every skip reason', () => {
  expect(
    projectRegisterLines({
      updated: 2,
      retired: 1,
      unretired: 1,
      skipped: 1,
      warnings: [
        'project old-name cannot mirror hosted name new-name because it collides with local project new-name',
      ],
    }),
  ).toEqual([
    'project register: 2 updated, 1 retired, 1 un-retired, 1 skipped',
    'project register skipped: project old-name cannot mirror hosted name new-name because it collides with local project new-name',
  ])
})

test('sync presentation reports released run payloads skipped by backfill', async () => {
  const output: string[] = []
  await syncCommand(
    { backfill: true },
    { log: (line) => output.push(line) },
    {
      sync: async () =>
        ({
          configured: false,
          pushed: 0,
          failed: 0,
          pending: 0,
          quarantined: [],
          blocked: [],
          backfill: {
            enqueued: 0,
            refreshedLinks: 0,
            refreshedNumbers: 0,
            refreshedRoots: 0,
            skippedReleased: 2,
            skippedLive: 1,
            scores: 0,
            reviews: { enqueuedReviews: 0, enqueuedReads: 0 },
            landingEvidence: {
              enqueuedLandings: 0,
              enqueuedOverrides: 0,
              enqueuedCarries: 0,
              enqueuedContentions: 0,
              enqueuedFlakes: 0,
              enqueuedPullRequestCi: 0,
            },
            releases: { enqueued: 0 },
          },
        }) as never,
      boardAdoption: {
        database: db(),
        hostedConfigured: () => false,
        signedIn: () => false,
      } as never,
    },
  )

  expect(output.find((line) => line.startsWith('backfill enqueued'))).toContain(
    'skipped-released 2, skipped-live 1',
  )
})

test('sync presentation reports only nonzero record-cache misses and its purge warning', async () => {
  const output: string[] = []
  let includeWaiting = true
  const dependencies = {
    sync: async () =>
      ({
        configured: true,
        pushed: 0,
        failed: 0,
        pending: 0,
        quarantined: [],
        blocked: [],
        orphans: 2,
        deletesBlocked: 1,
        purgeKept: 3,
        skippedDocs: 4,
        skippedSubjects: 0,
        purgeWarning: 'memberships unavailable',
        ...(includeWaiting
          ? {
              waitingOnUnregistered: [{ docId: 'doc-a', subjectId: 'subject-a', project: 'alpha' }],
            }
          : {}),
      }) as never,
    boardAdoption: {
      database: db(),
      hostedConfigured: () => false,
      signedIn: () => false,
    } as never,
  }
  await syncCommand({ backfill: false }, { log: (line) => output.push(line) }, dependencies)
  expect(output).toContain('record cache orphans: 2')
  expect(output).toContain('record cache deletes blocked: 1')
  expect(output).toContain('record cache purge rows kept: 3')
  expect(output).toContain('record cache docs skipped: 4')
  expect(output.some((line) => line.includes('subjects skipped'))).toBe(false)
  expect(output).toContain('record cache purge warning: memberships unavailable')
  expect(output).toContain(
    `record cache waiting: 1 doc on unregistered project alpha\nrefusal: record.cache-waiting-unregistered-project\ncleared by: ${PLATFORM_SLUG} project add alpha`,
  )

  includeWaiting = false
  output.length = 0
  await syncCommand({ backfill: false }, { log: (line) => output.push(line) }, dependencies)
  expect(output.some((line) => line.startsWith('record cache waiting:'))).toBe(false)
})

test('waiting docs are grouped once per unregistered project with its remedy', () => {
  expect(
    waitingOnUnregisteredLines([
      { docId: 'doc-a', subjectId: 'subject-a', project: 'alpha' },
      { docId: 'doc-a', subjectId: 'subject-b', project: 'alpha' },
      { docId: 'doc-b', subjectId: 'subject-c', project: 'alpha' },
    ]),
  ).toEqual([
    `record cache waiting: 2 docs on unregistered project alpha\nrefusal: record.cache-waiting-unregistered-project\ncleared by: ${PLATFORM_SLUG} project add alpha`,
  ])
})

test('scheduled sync installs a renamed SSH host without changing its pinned key alias', async () => {
  const home = mkdtempSync(join(tmpdir(), 'record-sync-ssh-'))
  try {
    const env = { HOME: home, [STATE_HOME_ENV]: join(home, 'state') }
    const localId = '10000000-0000-4000-8000-000000000001'
    const peerId = '10000000-0000-4000-8000-000000000002'
    const own = {
      status: 'accepted',
      spaceId: localId,
      id: localId,
      machineId: localId,
      name: 'local-box',
      addresses: [{ network: 'mesh', host: '100.64.0.1', port: 22 }],
      logins: [
        {
          user: 'operator',
          kind: PLATFORM_SLUG,
          default: true,
          allowedMachineIds: 'all',
          approval: 'none',
        },
      ],
      sshPublicKey: 'ssh-ed25519 AAAA',
      hostKey: 'ssh-ed25519 BBBB',
      signedAt: 1,
      wakeProvider: null,
      tunnelPublicKeys: [],
      signer: '',
      signature: '',
    } satisfies ListedSshHost
    const peer = {
      ...own,
      id: peerId,
      machineId: peerId,
      name: 'old-peer',
      addresses: [{ network: 'mesh', host: '100.64.0.2', port: 22 }],
      sshPublicKey: 'ssh-ed25519 CCCC',
      hostKey: 'ssh-ed25519 DDDD',
    }
    const externalNames: string[] = []
    const output: string[] = []
    const refresh = () =>
      refreshSshFiles({
        env,
        platformBin: join(home, 'fixture-cli'),
        external: async ({ entries }) => {
          const currentPeer = entries.find((entry) => entry.id === peerId)!
          expect(readFileSync(hosts, 'utf8')).toContain(`Host ${currentPeer.name}\n`)
          externalNames.push(currentPeer.name)
          return ['SSH external refresh fixture: login refused']
        },
        identity: () => ({ id: localId, user: 'operator' }),
        list: async () => [own, peer],
      })
    const sync = () =>
      syncCommand(
        { backfill: false },
        { log: (line) => output.push(line) },
        {
          sync: async () => ({
            configured: true,
            pushed: 0,
            failed: 0,
            pending: 0,
            quarantined: [],
            blocked: [],
          }),
          boardAdoption: { database: db(), hostedConfigured: () => false, signedIn: () => false },
          refreshSsh: () =>
            bestEffortRefreshSshFiles({ sessionPresent: true, failuresOnly: true, refresh }),
        },
      )
    const hosts = join(home, '.ssh', `${PLATFORM_SLUG}_hosts`)
    const knownHosts = join(home, '.ssh', `known_hosts_${PLATFORM_SLUG}`)
    await sync()
    expect(readFileSync(hosts, 'utf8')).toContain('Host old-peer\n')
    const pinnedKey = readFileSync(knownHosts, 'utf8')
    expect(pinnedKey).toBe(`${PLATFORM_SLUG}-${peerId} ${peer.hostKey}\n`)

    peer.name = 'new-peer'
    await sync()
    const updatedHosts = readFileSync(hosts, 'utf8')
    expect(updatedHosts).toContain('Host new-peer\n')
    expect(updatedHosts).not.toContain('old-peer')
    expect(readFileSync(knownHosts, 'utf8')).toBe(pinnedKey)
    expect(readFileSync(join(home, '.ssh', 'config'), 'utf8')).toContain(`Include "${hosts}"`)
    expect(externalNames).toEqual(['old-peer', 'new-peer'])
    expect(output.filter((line) => line.startsWith('SSH external refresh'))).toEqual([
      'SSH external refresh fixture: login refused',
      'SSH external refresh fixture: login refused',
    ])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
