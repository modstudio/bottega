import { Database } from 'bun:sqlite'
import { describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import { ConfigClientError } from '../../../shared/config-client.ts'
import { ConfigValueMissingError } from '../../../shared/config-store-read.ts'
import { HostedSecretError } from '../../../shared/hosted-secrets.ts'
import { setMachineValue } from '../../../shared/machine-config.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { RECORD_SIGN_IN_REMEDY } from '../../../shared/record-remedies.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import {
  installRecordSessionRunner,
  installRecordToken,
  memoryRecordSession,
} from '../../test/fixtures/record-session.ts'
import { catalogueVersionRecordId, workflowVersionRecordId } from '../../test/fixtures/workflow.ts'
import { configStoreFixture } from '../config-store/service.fixture.ts'
import { db } from '../database/db.ts'
import { applyMigrations } from '../database/migrations.ts'
import { seedWorkflows } from '../workflow/workflow-seeds.ts'
import {
  agentSecretChecks,
  decideRecordDoctorChecks,
  diagnoseRecord,
  hostedHubDestinationlessWriteFacts,
  localQuestionCountForSpace,
  recordDoctorExitCode,
  redactRecordPasswords,
  unattributedShare,
} from './record-doctor.ts'

test('record doctor resolves the hosted hub address from machine config', async () => {
  const root = mkdtempSync(join(tmpdir(), 'record-doctor-machine-config-'))
  const previousConfigHome = process.env.BOTTEGA_CONFIG_HOME
  const previousHostedUrl = process.env.BOTTEGA_HOSTED_URL
  const previousRecordApiUrl = process.env.BOTTEGA_RECORD_API_URL
  const requests: string[] = []
  const fetchMock = spyOn(globalThis, 'fetch').mockImplementation((async (input) => {
    requests.push(String(input))
    return Response.json({
      windowStart: '2026-12-01T00:00:00.000Z',
      unrecorded: 0,
      counts: [],
    })
  }) as typeof fetch)
  try {
    process.env.BOTTEGA_CONFIG_HOME = root
    delete process.env.BOTTEGA_HOSTED_URL
    delete process.env.BOTTEGA_RECORD_API_URL
    setMachineValue('hub.url', '  https://hub.example.test/  ')
    setMachineValue('record.api_url', 'https://record-api.example.test')
    installRecordToken('record-token')

    const checks = await diagnoseRecord()

    expect(requests).toContain('https://hub.example.test/v1/health/no-destination-writes')
    expect(checks.find((check) => check.name === 'destination-less hosted hub writes')).toEqual({
      name: 'destination-less hosted hub writes',
      status: 'pass',
      detail: '0 since 2026-12-01T00:00:00.000Z, last at none',
      section: 'customer',
    })
  } finally {
    installRecordToken(null)
    fetchMock.mockRestore()
    if (previousConfigHome === undefined) delete process.env.BOTTEGA_CONFIG_HOME
    else process.env.BOTTEGA_CONFIG_HOME = previousConfigHome
    if (previousHostedUrl === undefined) delete process.env.BOTTEGA_HOSTED_URL
    else process.env.BOTTEGA_HOSTED_URL = previousHostedUrl
    if (previousRecordApiUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
    else process.env.BOTTEGA_RECORD_API_URL = previousRecordApiUrl
    rmSync(root, { recursive: true, force: true })
  }
})

test('record doctor fails the doc owner check naming a project-less doc stored outside the personal space', async () => {
  const priorApiUrl = process.env.BOTTEGA_RECORD_API_URL
  process.env.BOTTEGA_RECORD_API_URL = 'https://record-api.example.test'
  const session = memoryRecordSession()
  installRecordSessionRunner(session.runner)
  session.setToken('fixture-session')
  const base = createMemoryRecordApiClient()
  installRecordApiClient({
    ...base,
    whoami: async () => ({
      ...(await base.whoami()),
      activeSpaceId: 'space-personal',
      personalSpaceId: 'space-personal',
      memberships: [],
    }),
  })
  db()
    .query(
      `INSERT INTO doc (scope,subject,slug,title,body,delivery,audiences,created_at,updated_at,record_id,space_id)
       VALUES ('global',NULL,'legacy-twin','Legacy','body','demand','["technical"]','a','a',?,'space-alpha')`,
    )
    .run(newRecordId())
  try {
    const checks = await diagnoseRecord({ recordUrl: '', migrateUrl: '' })
    const check = checks.find(
      (candidate) => candidate.name === 'record doc owners: docs stored outside their owner space',
    )
    expect(check?.status).toBe('fail')
    expect(check?.detail).toContain('local cache, stored in space-alpha: global/-/legacy-twin')
  } finally {
    installRecordSessionRunner(null)
    if (priorApiUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
    else process.env.BOTTEGA_RECORD_API_URL = priorApiUrl
  }
})

describe('record doctor decisions', () => {
  const healthyFacts = {
    apiConfigured: true,
    apiReachable: true,
    sessionAccepted: true,
    attributionFailure: null,
    activeSpaceId: 'space-1',
    memberships: [
      { spaceId: 'space-1', slug: 'workshop', permission: 'write' },
      { spaceId: 'space-2', slug: 'library', permission: 'read' },
    ],
    projects: [
      { name: PLATFORM_NAME, space: 'workshop' },
      { name: 'local-only', space: null },
    ],
    pendingOutboxRows: 2,
    runRecordBackfill: {
      enqueue: 0,
      'refresh-number': 0,
      'refresh-links': 0,
      'refresh-root': 0,
      none: 0,
      released: 0,
      live: 0,
    },
    quarantinedOutboxRows: [],
    noDestinationWrites: { windowStart: '2026-11-09T00:00:00.000Z', unrecorded: 0, counts: [] },
    hubNoDestinationWrites: { windowStart: '2026-11-09T00:00:00.000Z', unrecorded: 0, counts: [] },
    operatorConnectionPresent: false,
  } as const

  test('agent credential rows reach the doctor report and fail it', () => {
    const checks = decideRecordDoctorChecks({
      ...healthyFacts,
      agentCredentialChecks: [
        { name: 'agent API key secret MISSING_KEY', status: 'fail', section: 'customer' },
      ],
    })

    expect(checks).toContainEqual({
      name: 'agent API key secret MISSING_KEY',
      status: 'fail',
      section: 'customer',
    })
    expect(recordDoctorExitCode(checks)).toBe(1)
  })

  test('a healthy customer machine needs no operator connection or secret', () => {
    const checks = decideRecordDoctorChecks(healthyFacts)
    expect(recordDoctorExitCode(checks)).toBe(0)
    expect(checks.map((check) => check.name)).toEqual([
      'hosted API address configured',
      'hosted API reachable',
      'stored session accepted',
      'last run attribution resolution',
      'session active space',
      'membership workshop',
      'membership library',
      `project ${PLATFORM_NAME} declared space`,
      'local outbox pending rows',
      'local runs the record does not reflect',
      'local outbox quarantined rows',
      'destination-less hosted writes',
      'destination-less hosted hub writes',
    ])
    expect(JSON.stringify(checks)).not.toContain('BOTTEGA_RECORD_URL')
    expect(JSON.stringify(checks)).not.toContain('BETTER_AUTH_SECRET')
  })

  test('quarantined score rows direct the operator to automatic sync retirement', () => {
    const checks = decideRecordDoctorChecks({
      ...healthyFacts,
      quarantinedOutboxRows: [
        { id: 7, kind: 'score', reason: 'verdict refused' },
        { id: 8, kind: 'run', reason: 'write refused' },
      ],
    })
    const detail = checks.find((check) => check.name === 'local outbox quarantined rows')?.detail

    expect(detail).toContain(
      `7 score (verdict refused); a later score for this run retires it automatically on the next \`${PLATFORM_SLUG} record sync\`; do not retry it`,
    )
    expect(detail).toContain(`${PLATFORM_SLUG} record outbox retry orch:8`)
    expect(detail).not.toContain(`${PLATFORM_SLUG} record outbox retry orch:7`)
  })

  test('destination-less writes are grouped by route and cause without failing doctor', () => {
    const checks = decideRecordDoctorChecks({
      ...healthyFacts,
      noDestinationWrites: {
        windowStart: '2026-11-09T00:00:00.000Z',
        unrecorded: 0,
        counts: [
          {
            spaceId: 'space-1',
            route: '/v1/docs',
            cause: 'cli/1',
            occurrences: 2,
            lastAt: '2026-11-10T00:00:00.000Z',
          },
          {
            spaceId: 'space-2',
            route: '/v1/docs',
            cause: 'cli/1',
            occurrences: 3,
            lastAt: '2026-11-11T00:00:00.000Z',
          },
        ],
      },
    })
    expect(recordDoctorExitCode(checks)).toBe(0)
    expect(checks.find((check) => check.name === 'destination-less hosted writes')?.detail).toBe(
      '5 since 2026-11-09T00:00:00.000Z, last at 2026-11-11T00:00:00.000Z\n5  /v1/docs  cli/1',
    )
  })

  test('an unreachable destination-less write route fails doctor', () => {
    const failure =
      'hosted route /v1/health/no-destination-writes failed: connection refused; check machine config record.api_url and make the hosted record API reachable, then retry'
    const checks = decideRecordDoctorChecks({
      ...healthyFacts,
      noDestinationWrites: undefined,
      noDestinationWritesFailure: failure,
    })
    expect(recordDoctorExitCode(checks)).toBe(1)
    expect(checks.find((check) => check.name === 'destination-less hosted writes')?.detail).toBe(
      failure,
    )
  })

  test('hosted hub destination-less counts pass without failing doctor', () => {
    const checks = decideRecordDoctorChecks({
      ...healthyFacts,
      hubNoDestinationWrites: {
        windowStart: '2026-11-09T00:00:00.000Z',
        unrecorded: 0,
        counts: [
          {
            spaceId: 'space-1',
            route: '/v1/tasks',
            cause: 'cli/1',
            occurrences: 2,
            lastAt: '2026-11-11T00:00:00.000Z',
          },
        ],
      },
    })
    expect(recordDoctorExitCode(checks)).toBe(0)
    expect(
      checks.find((check) => check.name === 'destination-less hosted hub writes')?.detail,
    ).toBe(
      '2 since 2026-11-09T00:00:00.000Z, last at 2026-11-11T00:00:00.000Z\n2  /v1/tasks  cli/1',
    )
  })

  test('unrecorded destination-less writes fail doctor with a remedy', () => {
    const checks = decideRecordDoctorChecks({
      ...healthyFacts,
      noDestinationWrites: { ...healthyFacts.noDestinationWrites, unrecorded: 2 },
    })
    const check = checks.find((row) => row.name === 'destination-less hosted writes')
    expect(check).toMatchObject({ status: 'fail' })
    expect(check?.detail).toContain('2 destination-less writes could not be recorded')
    expect(check?.detail).toContain('check hosted record database connectivity and retry')
  })

  test('hosted hub destination-less failures fail doctor and never print zero', () => {
    const checks = decideRecordDoctorChecks({
      ...healthyFacts,
      hubNoDestinationWrites: undefined,
      hubNoDestinationWritesFailure: 'hub unavailable; retry',
    })
    const check = checks.find((row) => row.name === 'destination-less hosted hub writes')
    expect(check).toMatchObject({ status: 'fail', detail: 'hub unavailable; retry' })
    expect(check?.detail).not.toContain('0 since')
  })

  test('an accepted session with no memberships fails the active-space check', () => {
    const checks = decideRecordDoctorChecks({
      ...healthyFacts,
      activeSpaceId: null,
      memberships: [],
    })
    expect(checks).toContainEqual({
      name: 'session active space',
      status: 'fail',
      detail: expect.any(String),
      section: 'customer',
    })
  })

  test('an active id outside the memberships fails the active-space check', () => {
    const checks = decideRecordDoctorChecks({
      ...healthyFacts,
      activeSpaceId: 'space-stale',
    })
    expect(checks).toContainEqual({
      name: 'session active space',
      status: 'fail',
      detail: expect.any(String),
      section: 'customer',
    })
  })

  test('reports each way a local run can be missing from the record', () => {
    const checks = decideRecordDoctorChecks({
      ...healthyFacts,
      runRecordBackfill: {
        ...healthyFacts.runRecordBackfill,
        enqueue: 1,
        'refresh-number': 2,
        'refresh-links': 3,
        'refresh-root': 4,
      },
    })
    expect(checks).toContainEqual({
      name: 'local runs the record does not reflect',
      status: 'fail',
      detail: `10: enqueue 1, refresh-number 2, refresh-links 3, refresh-root 4; run \`${PLATFORM_SLUG} record push --backfill\``,
      section: 'customer',
    })
  })

  test('a stored-session attribution failure directs the customer to sign in', () => {
    const checks = decideRecordDoctorChecks({
      ...healthyFacts,
      attributionFailure: 'stored record session: keychain unavailable',
    })
    expect(checks).toContainEqual({
      name: 'last run attribution resolution',
      status: 'fail',
      detail: `stored record session: keychain unavailable; record session is missing or expired; run \`${PLATFORM_SLUG} record sign-in --email <email>\``,
      section: 'customer',
    })
  })

  test('a hosted-call attribution failure directs the customer to API reachability', () => {
    const checks = decideRecordDoctorChecks({
      ...healthyFacts,
      attributionFailure: 'record API: connection refused',
    })
    expect(checks).toContainEqual({
      name: 'last run attribution resolution',
      status: 'fail',
      detail:
        'record API: connection refused; check machine config record.api_url and make the hosted record API reachable, then retry',
      section: 'customer',
    })
  })

  test('an unreachable API fails with its remedy', () => {
    const checks = decideRecordDoctorChecks({
      ...healthyFacts,
      apiReachable: false,
      apiFailure:
        'check machine config record.api_url and make the hosted record API reachable, then retry',
      sessionAccepted: false,
      activeSpaceId: null,
      memberships: [],
    })
    expect(checks[1]).toEqual({
      name: 'hosted API reachable',
      status: 'fail',
      detail:
        'check machine config record.api_url and make the hosted record API reachable, then retry',
      section: 'customer',
    })
    expect(recordDoctorExitCode(checks)).toBe(1)
  })

  test('an unconfigured API directs the customer to machine config', () => {
    const checks = decideRecordDoctorChecks({
      ...healthyFacts,
      apiConfigured: false,
      apiReachable: false,
      sessionAccepted: false,
      activeSpaceId: null,
      memberships: [],
    })
    expect(checks[0]).toEqual({
      name: 'hosted API address configured',
      status: 'fail',
      detail: `run \`${PLATFORM_SLUG} config set record.api_url <address>\``,
      section: 'customer',
    })
  })

  test('a project declaring an unavailable space fails and names it', () => {
    const checks = decideRecordDoctorChecks({
      ...healthyFacts,
      projects: [{ name: 'foreign', space: 'outside' }],
    })
    expect(checks).toContainEqual({
      name: 'project foreign declared space',
      status: 'fail',
      detail: "outside is not one of the signed-in user's memberships; join it with an invitation",
      section: 'customer',
    })
    expect(recordDoctorExitCode(checks)).toBe(1)
  })

  test('does not diagnose project memberships when the session was not accepted', () => {
    const checks = decideRecordDoctorChecks({
      ...healthyFacts,
      sessionAccepted: false,
      activeSpaceId: null,
      memberships: [],
      projects: [{ name: 'unseen', space: 'outside' }],
    })
    expect(checks).not.toContainEqual(
      expect.objectContaining({ name: 'project unseen declared space' }),
    )
    expect(checks).toContainEqual({
      name: 'user memberships',
      status: 'fail',
      detail: `record session is missing or expired; run \`${PLATFORM_SLUG} record sign-in --email <email>\``,
      section: 'customer',
    })
  })

  test('operator checks appear only when the actor connection is present', () => {
    const operatorCheck = {
      name: 'record connection works',
      status: 'pass' as const,
    }
    expect(
      decideRecordDoctorChecks({
        ...healthyFacts,
        operatorChecks: [operatorCheck],
      }),
    ).not.toContainEqual(expect.objectContaining({ section: 'operator' }))
    expect(
      decideRecordDoctorChecks({
        ...healthyFacts,
        operatorConnectionPresent: true,
        operatorChecks: [operatorCheck],
      }),
    ).toContainEqual({ ...operatorCheck, section: 'operator' })
  })

  test('redacts URL passwords from diagnostics', () => {
    const url = 'postgres://record_actor:secret-value@record.example/db'
    expect(redactRecordPasswords(`could not connect to ${url}: secret-value`, [url])).toBe(
      'could not connect to postgres://record_actor:***@record.example/db: ***',
    )
  })

  test('reports unattributed rows rather than presenting a clean estate', () => {
    expect(unattributedShare(3, 4)).toBe('3/4 (75.0%) unattributed')
    expect(unattributedShare(0, 0)).toBe('0/0 (0.0%) unattributed')
  })

  test('counts synced questions for projects whose effective space is active', async () => {
    const database = new Database(':memory:')
    applyMigrations(database)
    seedWorkflows(database)
    database
      .query(
        `INSERT INTO project (record_id,name,path,settings) VALUES
         ('01990000-0000-7000-8000-000000000101','default','/default','{}'),
         ('01990000-0000-7000-8000-000000000102','other','/other','{}'),
         ('01990000-0000-7000-8000-000000000103','unknown','/unknown','{}')`,
      )
      .run()
    const addRun = database.query(
      `INSERT INTO run
       (number,record_id,project_record_id,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status)
       VALUES (?,?,?,'2026-09-25','codex','implement','sha',3,'ask','asking')`,
    )
    addRun.run(1, '01990000-0000-7000-8000-000000000001', '01990000-0000-7000-8000-000000000101')
    addRun.run(2, '01990000-0000-7000-8000-000000000002', '01990000-0000-7000-8000-000000000101')
    addRun.run(3, '01990000-0000-7000-8000-000000000003', '01990000-0000-7000-8000-000000000102')
    addRun.run(4, '01990000-0000-7000-8000-000000000004', '01990000-0000-7000-8000-000000000103')
    database
      .query(
        `INSERT INTO question (number,record_id,run_record_id,asked_at,question) VALUES
         (1,'${newRecordId()}','01990000-0000-7000-8000-000000000001','2026-09-25','default'),
         (2,'${newRecordId()}','01990000-0000-7000-8000-000000000002','2026-09-25','unsynced'),
         (3,'${newRecordId()}','01990000-0000-7000-8000-000000000003','2026-09-25','other'),
         (4,'${newRecordId()}','01990000-0000-7000-8000-000000000004','2026-09-25','unknown')`,
      )
      .run()
    const cursorRecordId = newRecordId()
    database
      .query(
        `INSERT INTO workflow_cursor
         (record_id,number,project,project_record_id,workflow_slug,mode_slug,instance_id,session_id,workflow_version_record_id,catalogue_version_record_id,
          args,ordinal,step_slug,state,closed,total_steps,created_at,updated_at)
         VALUES (?,1,'default','01990000-0000-7000-8000-000000000101','test','default','','session',?,?,'{}',0,'step','awaiting-ruling','[]',1,
                 '2026-09-25','2026-09-25')`,
      )
      .run(cursorRecordId, workflowVersionRecordId(database), catalogueVersionRecordId(database))
    database
      .query(
        `INSERT INTO question (number,record_id,workflow_cursor_record_id,asked_at,question)
         VALUES ((SELECT COALESCE(MAX(number),0)+1 FROM question),'${newRecordId()}',?,'2026-09-25','workflow')`,
      )
      .run(cursorRecordId)
    database
      .query(
        `INSERT INTO outbox (record_id,kind,row_id,payload,created_at,synced_at) VALUES (?,'run','01990000-0000-7000-8000-000000000001','{}','2026-09-25','2026-09-25'),
                ('01990000-0000-7000-8000-000000000003','run','01990000-0000-7000-8000-000000000003','{}','2026-09-25','2026-09-25'),
                ('01990000-0000-7000-8000-000000000004','run','01990000-0000-7000-8000-000000000004','{}','2026-09-25','2026-09-25')`,
      )
      .run(newRecordId())

    expect(
      await localQuestionCountForSpace(
        database,
        [
          { name: 'default', space: null },
          { name: 'other', space: 'other-space' },
        ],
        { id: 'space-id', slug: 'active-space' },
      ),
    ).toBe(3)
    database.close()
  })

  test('counts a synced question whose run has no project in the active space', async () => {
    const database = new Database(':memory:')
    applyMigrations(database)
    database
      .query(
        `INSERT INTO run
         (number,record_id,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status,task_record_id)
         VALUES (1,'01990000-0000-7000-8000-000000000001','2026-09-25','codex','implement',
                 'sha',3,'ask','asking','fixture-task')`,
      )
      .run()
    database
      .query(
        `INSERT INTO question (number,record_id,run_record_id,asked_at,question) VALUES ((SELECT COALESCE(MAX(number),0)+1 FROM question),'${newRecordId()}','01990000-0000-7000-8000-000000000001','2026-09-25','no project')`,
      )
      .run()
    database
      .query(
        `INSERT INTO outbox (record_id,kind,row_id,payload,created_at,synced_at) VALUES (?,'run','01990000-0000-7000-8000-000000000001','{}','2026-09-25','2026-09-25')`,
      )
      .run(newRecordId())

    expect(
      await localQuestionCountForSpace(database, [], {
        id: 'space-id',
        slug: 'active-space',
      }),
    ).toBe(1)
    database.close()
  })
})

describe('hosted hub destination-less write facts', () => {
  test('reports an unset hosted URL with a remedy', async () => {
    expect(await hostedHubDestinationlessWriteFacts({ token: 'token' })).toEqual({
      hubNoDestinationWritesFailure: `machine config hub.url is not set; run \`${PLATFORM_SLUG} config set hub.url <address>\``,
    })
  })

  test('reads zero counts with the record session bearer', async () => {
    const authorizations: Array<string | null> = []
    const result = await hostedHubDestinationlessWriteFacts({
      hostedUrl: 'https://hub.example.test/',
      token: 'secret-token',
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        authorizations.push(new Headers(init?.headers as HeadersInit).get('authorization'))
        return Response.json({ windowStart: '2026-10-28T00:00:00.000Z', unrecorded: 0, counts: [] })
      }) as unknown as typeof fetch,
    })
    expect(authorizations).toEqual(['Bearer secret-token'])
    expect(result.hubNoDestinationWrites?.counts).toEqual([])
  })

  test('reports unreachable and non-success responses with remedies', async () => {
    const unreachable = await hostedHubDestinationlessWriteFacts({
      hostedUrl: 'https://hub.example.test',
      token: 'token',
      fetchImpl: (async () => {
        throw new Error('connection refused')
      }) as unknown as typeof fetch,
    })
    expect(unreachable.hubNoDestinationWritesFailure).toContain('connection refused')
    expect(unreachable.hubNoDestinationWritesFailure).toContain('check machine config hub.url')

    const nonSuccess = await hostedHubDestinationlessWriteFacts({
      hostedUrl: 'https://hub.example.test',
      token: 'token',
      fetchImpl: (async () => new Response('no', { status: 503 })) as unknown as typeof fetch,
    })
    expect(nonSuccess.hubNoDestinationWritesFailure).toContain('returned 503')
    expect(nonSuccess.hubNoDestinationWritesFailure).toContain('check machine config hub.url')
  })

  test('reports a 401 with the record sign-in remedy', async () => {
    const result = await hostedHubDestinationlessWriteFacts({
      hostedUrl: 'https://hub.example.test',
      token: 'token',
      fetchImpl: (async () => new Response('no', { status: 401 })) as unknown as typeof fetch,
    })
    expect(result.hubNoDestinationWritesFailure).toContain('returned 401')
    expect(result.hubNoDestinationWritesFailure).toContain(RECORD_SIGN_IN_REMEDY)
  })
})

describe('record doctor agent secrets', () => {
  test('distinguishes a missing config path from a set-but-empty path', async () => {
    const missing = await agentSecretChecks(
      [{ enabled: true, apiKeySecret: 'missing/api-key' }],
      async (path) => {
        throw new ConfigValueMissingError(path)
      },
    )
    const empty = await agentSecretChecks(
      [{ enabled: true, apiKeySecret: 'empty/token' }],
      async () => '',
    )

    expect(missing[0]?.detail).toBe(
      `permanent: config missing/api-key is missing; run ${PLATFORM_SLUG} config set missing/api-key --type api-key`,
    )
    expect(empty[0]?.detail).toBe(
      `permanent: secret is set but empty\ncleared by: ${PLATFORM_SLUG} config set empty/token --type token`,
    )
  })

  test('reports a legacy non-path reference without throwing while rendering the remedy', async () => {
    const checks = await agentSecretChecks(
      [{ enabled: true, apiKeySecret: 'LEGACY_KEY' }],
      async (path) => {
        throw new ConfigValueMissingError(path)
      },
    )

    expect(checks[0]?.detail).toBe(
      'permanent: config LEGACY_KEY is missing; replace legacy config reference LEGACY_KEY with a slash-delimited config path',
    )
  })

  test('checks each distinct enabled-agent secret once without reporting its value', async () => {
    const { store, project } = configStoreFixture()
    await store.setConfig({
      path: 'shared/api-key',
      type: 'api-key',
      value: 'SECRET_VALUE_MARKER',
      project,
      scope: 'shared',
    })
    const calls: string[][] = []
    const checks = await agentSecretChecks(
      [
        { enabled: true, apiKeySecret: 'shared/api-key' },
        { enabled: true, apiKeySecret: 'shared/api-key' },
        { enabled: false, apiKeySecret: 'disabled/api-key' },
      ],
      async (path) => {
        calls.push([path])
        return (await store.getConfig(path, project)).value
      },
    )

    expect(calls).toEqual([['shared/api-key']])
    expect(checks).toEqual([
      {
        name: 'agent API key secret shared/api-key',
        status: 'pass',
        section: 'customer',
      },
    ])
    expect(JSON.stringify(checks)).not.toContain('SECRET_VALUE_MARKER')
    expect(JSON.stringify(checks)).not.toContain('disabled/api-key')
  })

  test('classifies a wrapped service failure with only safe cause facts', async () => {
    const sensitiveMarker = 'SECRET_RESPONSE_MARKER'
    const cause = new ConfigClientError('response', '/v1/config/secrets/SEALED_KEY', 503)
    cause.message = sensitiveMarker
    const checks = await agentSecretChecks(
      [{ enabled: true, apiKeySecret: 'SEALED_KEY' }],
      async () => {
        throw new HostedSecretError('SEALED_KEY', 'hosted-failure', cause)
      },
    )

    expect(checks[0]).toMatchObject({
      name: 'agent API key secret SEALED_KEY',
      status: 'fail',
      section: 'customer',
    })
    expect(checks[0]?.detail).toContain('transient')
    expect(checks[0]?.detail).toContain('cause: ConfigClientError')
    expect(checks[0]?.detail).toContain('status: 503')
    expect(checks[0]?.detail).toContain('reason: response')
    expect(checks[0]?.detail).not.toContain(sensitiveMarker)
  })

  test('an unreachable hosted record clears by waiting, not by running the doctor again as a fix', async () => {
    const checks = await agentSecretChecks(
      [{ enabled: true, apiKeySecret: 'SEALED_KEY' }],
      async () => {
        throw new ConfigClientError('unreachable', '/v1/config/secrets/SEALED_KEY')
      },
    )

    expect(checks[0]?.detail).toContain('transient')
    expect(checks[0]?.detail).toContain('cleared by: wait for the hosted record to recover')
    expect(checks[0]?.detail).not.toContain('checked by:')
  })

  test('a hosted failure without a service cause names a command, not a vague retry', async () => {
    const checks = await agentSecretChecks(
      [{ enabled: true, apiKeySecret: 'SEALED_KEY' }],
      async () => {
        throw new HostedSecretError('SEALED_KEY', 'hosted-failure', new Error('transport'))
      },
    )

    expect(checks[0]?.detail).toContain('cleared by: wait for the hosted record to recover')
  })
})
