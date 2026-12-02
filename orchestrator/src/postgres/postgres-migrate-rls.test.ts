import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  newRecordId,
  PLATFORM_SPACE_ID,
  RECORD_ACTOR_ROLE,
  RECORD_AUTH_ROLE,
  RECORD_OWNER_ROLE,
  RECORD_READER_ROLE,
} from '../../../shared/record/schema.ts'
import { recordRequestHeaders } from '../../../shared/record-request-headers.ts'
import { registerHostedCanonProofs } from '../../test/canon-import-proof.ts'
import { asSpace, asSpaces, psql, succeeds } from '../../test/fixtures/postgres-rls.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import {
  installPostgresAuthEnvironment,
  invitationApiClient,
  registerInvitationAuthProofs,
  SIGN_UP_AUTH,
  signUpInvitationFixtures,
  testRecordAuth,
} from '../../test/fixtures/record-auth-postgres.ts'
import {
  installRecordSessionRunner,
  memoryRecordSession,
} from '../../test/fixtures/record-session.ts'
import { registerBoardApiProofs, registerBoardRlsProofs } from '../../test/postgres-board-proof.ts'
import { registerConfigAccessSpaceCreationProof } from '../../test/postgres-config-access-auth-proof.ts'
import { registerHostedConfigProofs } from '../../test/postgres-config-proof.ts'
import { registerConnectionBudgetProof } from '../../test/postgres-connection-budget-proof.ts'
import { registerRecordGrantProofs } from '../../test/postgres-grant-proof.ts'
import { registerLandingEvidenceRlsProof } from '../../test/postgres-landing-evidence-proof.ts'
import { registerMachineJoinProof } from '../../test/postgres-machine-join-proof.ts'
import { registerProjectSpaceProofs } from '../../test/postgres-project-space-proof.ts'
import { registerPublicDocProofs } from '../../test/postgres-public-doc-proof.ts'
import { registerQuestionChangeFeedProof } from '../../test/postgres-question-change-proof.ts'
import { registerQuestionTaskRecordSyncProof } from '../../test/postgres-question-task-proof.ts'
import { registerRecordRetentionProof } from '../../test/postgres-record-retention-proof.ts'
import { registerActiveSpaceProofs } from '../../test/postgres-remembered-space-proof.ts'
import * as ids from '../../test/postgres-rls-values.ts'
import { proveHostedDocs, registerScoreRecordSyncProof } from '../../test/postgres-score-proof.ts'
import { registerPostgresSignInProofs } from '../../test/postgres-sign-in-proof.ts'
import {
  registerSpaceAgentRlsProof,
  registerSpaceAgentServiceProof,
} from '../../test/postgres-space-agent-proof.ts'
import { registerStaleMembershipProof } from '../../test/postgres-stale-membership-proof.ts'
import { registerTaskFlowReadThroughTakeoverProof } from '../../test/postgres-task-flow-proof.ts'
import { startRecordApiServer } from '../record/record-api-server.ts'
import { type recordAuth, setActiveRecordSpaceForSession } from '../record/record-auth.ts'
import { signUpCommand, whoamiCommand } from '../record/record-auth-command.ts'
import { diagnoseRecord, recordDoctorExitCode } from '../record/record-doctor.ts'
import {
  acceptRecordInvitation,
  inviteToRecordSpace,
  pendingRecordInvitations,
  recordMemberships,
  switchRecordSpace,
} from '../record/record-space.ts'
import {
  appliedRecordMigrationCount,
  migratePostgres,
  recordMigrationCount,
} from './postgres-migrate.ts'

const recordSession = memoryRecordSession()

const container = process.env.BOTTEGA_TEST_POSTGRES_CONTAINER
const ownerUrl = process.env.BOTTEGA_RECORD_MIGRATE_URL
const { BOTTEGA_RECORD_URL: actorUrl, RECORD_AUTH_DATABASE_URL: authUrl } = process.env
const realPostgres = container && ownerUrl && actorUrl ? describe : describe.skip
realPostgres('RLS proof against real Postgres', () => {
  const cliOutput: string[] = []
  let authUserA = ''
  let authUserB = ''
  let authSpaceA = ''
  let authSpaceB = ''
  let repairSpace = ''
  let tokenA = ''
  let tokenB = ''
  let repairToken = ''
  let pendingInvitation = ''
  let invitationAuth: ReturnType<typeof recordAuth>
  let invitationClient: ReturnType<typeof invitationApiClient>
  let apiServer: Awaited<ReturnType<typeof startRecordApiServer>>
  const invitationEmails: Array<Parameters<NonNullable<Parameters<typeof recordAuth>[4]>>[0]> = []
  const [authProjectA, authProjectB] = [newRecordId(), newRecordId()]
  const authRunA = newRecordId()
  const authRunB = newRecordId()
  const authMachineKeyId = 'AAAAAAAAAAAAAAAAAAAAAA'
  const actorSession = async (token: string) => {
    const auth = testRecordAuth(actorUrl!)
    try {
      return await auth.api.getSession({ headers: recordRequestHeaders({ bearerToken: token }) })
    } finally {
      await auth.close()
    }
  }

  beforeAll(async () => {
    installPostgresAuthEnvironment()
    invitationAuth = testRecordAuth(actorUrl!, authUrl, async (input) => {
      invitationEmails.push(input)
    })
    invitationClient = invitationApiClient(invitationAuth, recordSession.token)
    await migratePostgres()

    succeeds(
      'postgres',
      'postgres',
      `
      INSERT INTO space (id, name, slug, created_at) VALUES
        ('${ids.SPACE_A}', 'space-a', 'space-a', now()), ('${ids.SPACE_B}', 'space-b', 'space-b', now());
      INSERT INTO "user" (id, email, name, created_at)
        VALUES ('${ids.USER_A}', 'owner@example.test', 'Owner', now());
      INSERT INTO membership (id, space_id, user_id, role, permission, created_at)
        VALUES
        ('01990000-0000-7000-8000-000000000011', '${ids.SPACE_A}', '${ids.USER_A}', 'member', 'write', now()),
        ('01990000-0000-7000-8000-000000000012', '${ids.SPACE_B}', '${ids.USER_A}', 'member', 'write', now());
      INSERT INTO invitation
        (id,space_id,email,inviter_id,role,status,expires_at,created_at)
      VALUES
        ${signUpInvitationFixtures(ids.SPACE_A, ids.USER_A)};
      INSERT INTO project (id, space_id, name, key_prefixes, created_at) VALUES
        ('${ids.PROJECT_A}', '${ids.SPACE_A}', 'alpha', ARRAY['DEV'], now()),
        ('${ids.PROJECT_A2}', '${ids.SPACE_A}', 'alpha-two', ARRAY['DEV'], now()),
        ('${ids.PROJECT_B}', '${ids.SPACE_B}', 'beta', ARRAY['DEV'], now()),
        ('${ids.PLATFORM_PROJECT}', '${PLATFORM_SPACE_ID}', '${PLATFORM_SLUG}', ARRAY['DEV'], now());
      INSERT INTO machine (id, user_id, name, registered_at, last_seen)
        VALUES ('${ids.MACHINE_A}', '${ids.USER_A}', 'proof-machine', now(), now());
      INSERT INTO run (
        id, space_id, project_id, machine_id, started_by_user_id, started_at, agent, job,
        prompt_sha, prompt_bytes, prompt_head, probe, status, turn, no_failover,
        automatic_failover, work_preserved, created_at, updated_at
      ) VALUES
        ('${ids.RUN_A}', '${ids.SPACE_A}', '${ids.PROJECT_A}', '${ids.MACHINE_A}', '${ids.USER_A}', now(), 'proof', 'proof',
         'a', 1, 'a', false, 'ok', 1, false, false, false, now(), now()),
        ('${ids.RUN_B}', '${ids.SPACE_B}', '${ids.PROJECT_B}', '${ids.MACHINE_A}', '${ids.USER_A}', now(), 'proof', 'proof',
         'b', 1, 'b', false, 'ok', 1, false, false, false, now(), now());
      INSERT INTO seq (id, space_id, project_id, name, next) VALUES
        ('${newRecordId()}', '${ids.SPACE_A}', '${ids.PROJECT_A}', 'task:DEV', 446),
        ('${newRecordId()}', '${ids.SPACE_A}', '${ids.PROJECT_A}', 'dev', 21),
        ('${newRecordId()}', '${ids.SPACE_A}', '${ids.PROJECT_A2}', 'task:DEV', 12),
        ('${newRecordId()}', '${ids.SPACE_B}', '${ids.PROJECT_B}', 'task:DEV', 9);
      INSERT INTO review
        (id, space_id, project_id, machine_id, recorded_at, created_at, updated_at)
      VALUES
        ('${ids.REVIEW_A}', '${ids.SPACE_A}', '${ids.PROJECT_A}', '${ids.MACHINE_A}', now(), now(), now()),
        ('${ids.REVIEW_B}', '${ids.SPACE_B}', '${ids.PROJECT_B}', '${ids.MACHINE_A}', now(), now(), now());
      INSERT INTO review_lens
        (id, space_id, review_id, run_id, machine_id, lens, agent,
         standards_read, files_covered, commands_run, could_not_verify, mcp_tools, docs_read,
         substitutes, created_at, updated_at)
      VALUES
        ('01990000-0000-7000-8000-00000000005a', '${ids.SPACE_A}', '${ids.REVIEW_A}', '${ids.RUN_A}', '${ids.MACHINE_A}',
         'craft', 'proof', '[]', '[]', '[]', '[]', '[]', '[]', '[]', now(), now()),
        ('01990000-0000-7000-8000-00000000005b', '${ids.SPACE_B}', '${ids.REVIEW_B}', '${ids.RUN_B}', '${ids.MACHINE_A}',
         'craft', 'proof', '[]', '[]', '[]', '[]', '[]', '[]', '[]', now(), now());
      INSERT INTO review_finding
        (id, space_id, review_id, review_lens_id, machine_id, ordinal, severity,
         location, evidence, proposed_correction, created_at, updated_at)
      VALUES
        ('01990000-0000-7000-8000-00000000006a', '${ids.SPACE_A}', '${ids.REVIEW_A}', '01990000-0000-7000-8000-00000000005a', '${ids.MACHINE_A}', 1, 'major', 'a', 'a', 'a', now(), now()),
        ('01990000-0000-7000-8000-00000000006b', '${ids.SPACE_B}', '${ids.REVIEW_B}', '01990000-0000-7000-8000-00000000005b', '${ids.MACHINE_A}', 1, 'major', 'b', 'b', 'b', now(), now());
      INSERT INTO landing
        (id, space_id, project_id, machine_id, branch, status, started_at, created_at, updated_at)
      VALUES
        ('01990000-0000-7000-8000-00000000007a', '${ids.SPACE_A}', '${ids.PROJECT_A}', '${ids.MACHINE_A}', 'a', 'landed', now(), now(), now()),
        ('01990000-0000-7000-8000-00000000007b', '${ids.SPACE_B}', '${ids.PROJECT_B}', '${ids.MACHINE_A}', 'b', 'landed', now(), now(), now());
      INSERT INTO landing_override
        (id, space_id, project_id, machine_id, branch, tip, tree, reason, at, created_at, updated_at)
      VALUES
        ('01990000-0000-7000-8000-00000000008a', '${ids.SPACE_A}', '${ids.PROJECT_A}', '${ids.MACHINE_A}', 'a', 'tip', 'tree', 'reason', now(), now(), now()),
        ('01990000-0000-7000-8000-00000000008b', '${ids.SPACE_B}', '${ids.PROJECT_B}', '${ids.MACHINE_A}', 'b', 'tip', 'tree', 'reason', now(), now(), now());
      INSERT INTO landing_review_carry
        (id, space_id, project_id, machine_id, branch, tip, tree, review_id,
         reviewed_commit, reviewed_tree, patch_id, old_base, new_base, at, created_at, updated_at)
      VALUES
        ('01990000-0000-7000-8000-00000000009a', '${ids.SPACE_A}', '${ids.PROJECT_A}', '${ids.MACHINE_A}', 'a', 'tip', 'tree', '${ids.REVIEW_A}', 'commit', 'tree', 'patch', 'old', 'new', now(), now(), now()),
        ('01990000-0000-7000-8000-00000000009b', '${ids.SPACE_B}', '${ids.PROJECT_B}', '${ids.MACHINE_A}', 'b', 'tip', 'tree', '${ids.REVIEW_B}', 'commit', 'tree', 'patch', 'old', 'new', now(), now(), now());
      INSERT INTO contention
        (id, space_id, machine_id, at, resource_kind, resource_key, event_kind, created_at, updated_at)
      VALUES
        ('01990000-0000-7000-8000-00000000010a', '${ids.SPACE_A}', '${ids.MACHINE_A}', now(), 'lock', 'a', 'wait', now(), now()),
        ('01990000-0000-7000-8000-00000000010b', '${ids.SPACE_B}', '${ids.MACHINE_A}', now(), 'lock', 'b', 'wait', now(), now());
      INSERT INTO test_flake
        (id, space_id, project_id, machine_id, test, file, load_at_failure, at, created_at, updated_at)
      VALUES
        ('01990000-0000-7000-8000-00000000011a', '${ids.SPACE_A}', '${ids.PROJECT_A}', '${ids.MACHINE_A}', 'a', 'a.ts', '{}', now(), now(), now()),
        ('01990000-0000-7000-8000-00000000011b', '${ids.SPACE_B}', '${ids.PROJECT_B}', '${ids.MACHINE_A}', 'b', 'b.ts', '{}', now(), now(), now());
      INSERT INTO branch_disposal
        (id,space_id,project_id,machine_id,branch,tip,reason,note,archive_ref,
         archive_expires_at,actor_session,disposed_at,created_at,updated_at)
      VALUES
        ('01990000-0000-7000-8000-00000000012a', '${ids.SPACE_A}', '${ids.PROJECT_A}', '${ids.MACHINE_A}', 'a', 'tip-a', 'throwaway', 'proof', 'refs/orch/archive/a', now() + interval '30 days', 'session-a', now(), now(), now()),
        ('01990000-0000-7000-8000-00000000012b', '${ids.SPACE_B}', '${ids.PROJECT_B}', '${ids.MACHINE_A}', 'b', 'tip-b', 'throwaway', 'proof', 'refs/orch/archive/b', now() + interval '30 days', 'session-b', now(), now(), now());
    `,
    )

    if (process.env.BOTTEGA_TEST_POSTGRES_FALSIFY === 'revoke-project-select') {
      const revoked = psql(
        RECORD_OWNER_ROLE,
        'owner-password',
        `REVOKE SELECT ON project FROM ${RECORD_ACTOR_ROLE};`,
      )
      expect(revoked.code, revoked.stderr).toBe(0)
    }

    apiServer = await startRecordApiServer({
      ...process.env,
      PORT: '0',
      BOTTEGA_RECORD_URL: actorUrl!,
      RECORD_AUTH_DATABASE_URL: authUrl!,
      RECORD_HUB_URL: process.env.RECORD_HUB_URL,
    })
    process.env.BOTTEGA_RECORD_API_URL = `http://127.0.0.1:${apiServer.port}`
    // The record API serves the same destination-less report contract as the hosted hub,
    // so record doctor's hub check reads it here; this suite proves ownership, not the hub.
    process.env.BOTTEGA_HOSTED_URL = process.env.BOTTEGA_RECORD_API_URL
    installRecordApiClient(null)
    installRecordSessionRunner(recordSession.runner)
    const storedToken = () => recordSession.token()!
    await signUpCommand(
      SIGN_UP_AUTH.emailA,
      'Auth A',
      async () => SIGN_UP_AUTH.password,
      {
        log: (value) => cliOutput.push(value),
      },
      undefined,
      { applySettings: async () => [] },
    )
    tokenA = storedToken()
    const first = await actorSession(tokenA)
    if (!first?.session.activeOrganizationId) throw new Error('first signup has no active space')
    authUserA = first.user.id
    authSpaceA = first.session.activeOrganizationId

    await signUpCommand(
      SIGN_UP_AUTH.emailB,
      'Auth B',
      async () => SIGN_UP_AUTH.password,
      {
        log: (value) => cliOutput.push(value),
      },
      undefined,
      { applySettings: async () => [] },
    )
    tokenB = storedToken()
    const second = await actorSession(tokenB)
    if (!second?.session.activeOrganizationId) throw new Error('second signup has no active space')
    authUserB = second.user.id
    authSpaceB = second.session.activeOrganizationId

    const repairAuth = testRecordAuth(actorUrl!)
    try {
      const repair = await repairAuth.api.signUpEmail({
        body: SIGN_UP_AUTH.repairBody,
      })
      if (!repair.token) throw new Error('repair signup has no bearer token')
      repairToken = repair.token
      const repairSession = await repairAuth.api.getSession({
        headers: recordRequestHeaders({ bearerToken: repair.token }),
      })
      if (!repairSession?.session.activeOrganizationId)
        throw new Error('repair signup has no active space')
      repairSpace = repairSession.session.activeOrganizationId
    } finally {
      await repairAuth.close()
    }

    succeeds(
      'postgres',
      'postgres',
      `DELETE FROM invitation WHERE id IN
        ('${SIGN_UP_AUTH.invitationA}','${SIGN_UP_AUTH.invitationB}','${SIGN_UP_AUTH.invitationRepair}');
       INSERT INTO project (id,space_id,name,key_prefixes,created_at) VALUES
        ('${authProjectA}','${authSpaceA}','auth-a-project',ARRAY['AA'],now()),
        ('${authProjectB}','${authSpaceB}','auth-b-project',ARRAY['BB'],now());
       INSERT INTO run (
         id,space_id,project_id,machine_id,started_by_user_id,started_at,agent,job,prompt_sha,
         prompt_bytes,prompt_head,probe,status,turn,no_failover,automatic_failover,
         work_preserved,created_at,updated_at
       ) VALUES
        ('${authRunA}','${authSpaceA}','${authProjectA}','${ids.MACHINE_A}','${ids.USER_A}',now(),'proof','proof','a',1,'a',false,'ok',1,false,false,false,now(),now()),
        ('${authRunB}','${authSpaceB}','${authProjectB}','${ids.MACHINE_A}','${ids.USER_A}',now(),'proof','proof','b',1,'b',false,'ok',1,false,false,false,now(),now());`,
    )

    recordSession.setToken(tokenA)
    pendingInvitation = await inviteToRecordSpace(
      SIGN_UP_AUTH.emailB,
      'member',
      authSpaceA,
      invitationClient,
    )
    succeeds(
      'postgres',
      'postgres',
      `INSERT INTO invitation
        (id,space_id,email,inviter_id,role,status,expires_at,created_at)
       VALUES
        ('${ids.WRONG_EMAIL_INVITATION}','${authSpaceA}','${SIGN_UP_AUTH.emailA}','${authUserA}','member','pending',now() + interval '1 day',now()),
        ('${ids.EXPIRED_INVITATION}','${authSpaceA}','${SIGN_UP_AUTH.emailB}','${authUserA}','member','pending',now() - interval '1 day',now()),
        ('${ids.ACCEPTED_INVITATION}','${authSpaceA}','${SIGN_UP_AUTH.emailB}','${authUserA}','member','accepted',now() + interval '1 day',now());`,
    )
  })

  beforeEach(() => {
    process.env.BETTER_AUTH_SECRET = 'postgres-harness-secret-at-least-thirty-two-characters'
    installRecordApiClient(null)
    recordSession.setToken(tokenA)
  })

  test('machine API keys verify through FORCE RLS and update lastRequest without requestCount', async () => {
    const apiUrl = `http://127.0.0.1:${apiServer.port}`
    const mintedResponse = await fetch(`${apiUrl}/v1/config/machine-credentials`, {
      method: 'POST',
      headers: recordRequestHeaders({
        bearerToken: tokenA,
        headers: { 'content-type': 'application/json' },
      }),
      body: JSON.stringify({ machineId: authMachineKeyId, spaceId: authSpaceA }),
    })
    expect(mintedResponse.status).toBe(201)
    const minted = (await mintedResponse.json()) as { id: string; key: string }

    const whoami = await fetch(`${apiUrl}/v1/whoami`, {
      headers: recordRequestHeaders({ apiKey: minted.key }),
    })
    expect(whoami.status).toBe(200)
    expect(await whoami.json()).toMatchObject({
      activeSpaceId: authSpaceA,
      machine: `machine:${authMachineKeyId}`,
      user: { id: authUserA },
    })
    const usage = succeeds(
      RECORD_AUTH_ROLE,
      'auth-password',
      `SELECT (last_request IS NOT NULL)::text || '|' || request_count::text FROM apikey WHERE id='${minted.id}'`,
    )
    expect(usage).toBe('true|0')
    for (const [role, password] of [
      [RECORD_ACTOR_ROLE, 'actor-password'],
      [RECORD_READER_ROLE, 'reader-password'],
    ] as const) {
      const denied = psql(role, password, 'SELECT id FROM apikey')
      expect(denied.code).not.toBe(0)
    }

    const replacementResponse = await fetch(`${apiUrl}/v1/config/machine-credentials`, {
      method: 'POST',
      headers: recordRequestHeaders({
        bearerToken: tokenA,
        headers: { 'content-type': 'application/json' },
      }),
      body: JSON.stringify({ machineId: authMachineKeyId, spaceId: authSpaceA }),
    })
    expect(replacementResponse.status).toBe(201)
    const replacement = (await replacementResponse.json()) as { key: string }
    expect(
      (
        await fetch(`${apiUrl}/v1/whoami`, {
          headers: recordRequestHeaders({ apiKey: minted.key }),
        })
      ).status,
    ).toBe(401)

    const deleted = await fetch(
      `${apiUrl}/v1/config/machine-credentials/${encodeURIComponent(authMachineKeyId)}`,
      { method: 'DELETE', headers: recordRequestHeaders({ apiKey: replacement.key }) },
    )
    expect([deleted.status, await deleted.json()]).toEqual([200, { deleted: true }])
    expect(
      (
        await fetch(`${apiUrl}/v1/whoami`, {
          headers: recordRequestHeaders({ apiKey: replacement.key }),
        })
      ).status,
    ).toBe(401)
  })

  afterAll(async () => {
    await apiServer?.stop(true)
    await invitationAuth?.close()
    installRecordSessionRunner(null)
    installRecordApiClient(createMemoryRecordApiClient())
    delete process.env.BETTER_AUTH_SECRET
    delete process.env.BETTER_AUTH_URL
    delete process.env.RECORD_HUB_URL
    delete process.env.RECORD_AUTH_DATABASE_URL
    delete process.env.BOTTEGA_RECORD_API_URL
    delete process.env.BOTTEGA_HOSTED_URL
    if (!container) return
    psql(
      'postgres',
      'postgres',
      `
      DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public AUTHORIZATION ${RECORD_OWNER_ROLE};
      DROP SCHEMA IF EXISTS drizzle CASCADE;
    `,
    )
  })

  registerInvitationAuthProofs(psql, actorUrl!, succeeds, SIGN_UP_AUTH.password)
  registerRecordRetentionProof(actorUrl!)
  registerHostedConfigProofs(actorUrl!, ids.SPACE_A, ids.SPACE_B, ids.USER_A)
  registerConfigAccessSpaceCreationProof({
    actorUrl: () => actorUrl!,
    authUrl: () => authUrl!,
    token: () => tokenA,
    otherToken: () => tokenB,
    userId: () => authUserA,
    otherUserId: () => authUserB,
    cliOutput: () => cliOutput,
    succeeds: (source) => succeeds('postgres', 'postgres', source),
    psql: (source, user = 'postgres', password = 'postgres') => psql(user, password, source),
    apiUrl: () => `http://127.0.0.1:${apiServer.port}`,
  })
  registerMachineJoinProof({
    apiUrl: () => `http://127.0.0.1:${apiServer.port}`,
    token: () => tokenA,
    otherToken: () => tokenB,
    userId: () => authUserA,
    otherUserId: () => authUserB,
    succeeds: (source) => succeeds('postgres', 'postgres', source),
  })
  registerBoardRlsProofs({
    admin: (s) => succeeds('postgres', 'postgres', s),
    psql,
    readerRole: RECORD_READER_ROLE,
  })
  registerBoardApiProofs({ actorUrl: actorUrl!, spaceA: ids.SPACE_A, userA: ids.USER_A, succeeds })
  registerPublicDocProofs({
    spaces: [ids.SPACE_A, ids.SPACE_B, actorUrl!],
    projects: [ids.PROJECT_A, ids.PROJECT_A2, ids.PROJECT_B],
    ownerUserId: ids.USER_A,
    session: () => [authUserA, tokenA, recordSession.setToken],
    admin: (statement) => succeeds('postgres', 'postgres', statement),
    psql,
  })

  registerProjectSpaceProofs({
    actorUrl: actorUrl!,
    actorRole: RECORD_ACTOR_ROLE,
    machineId: ids.MACHINE_A,
    userId: () => authUserA,
    ...{ firstSpaceId: ids.SPACE_A, firstProjectId: ids.PROJECT_A },
    ...{ secondSpaceId: ids.SPACE_B, secondProjectId: ids.PROJECT_B },
    otherRunId: ids.RUN_B,
    token: (user = 'a') => (user === 'a' ? tokenA : tokenB),
    setToken: (token) => recordSession.setToken(token),
    asSpace,
    admin: (statement) => succeeds('postgres', 'postgres', statement),
  })

  registerPostgresSignInProofs({
    repairSpace: () => repairSpace,
    succeeds: (source) => succeeds('postgres', 'postgres', source),
    repair: { email: SIGN_UP_AUTH.emailRepair, password: SIGN_UP_AUTH.password },
    customer: {
      email: SIGN_UP_AUTH.emailB,
      password: SIGN_UP_AUTH.password,
      userId: () => authUserB,
    },
  })

  test('signed-in users see their memberships and spaces but not another space records', () => {
    const visible = psql(
      RECORD_ACTOR_ROLE,
      'actor-password',
      `SET app.user_id='${authUserB}'; SET app.space_id='${authSpaceB}';
       SELECT count(*) FROM membership WHERE user_id='${authUserB}';
       SELECT count(*) FROM membership WHERE space_id='${authSpaceA}';
       SELECT count(*) FROM space WHERE id='${authSpaceB}';
       SELECT count(*) FROM project WHERE id='${authProjectA}';
       SELECT count(*) FROM run WHERE id='${authRunA}';`,
    )
    expect(visible.code, visible.stderr).toBe(0)
    expect(visible.stdout.split('\n')).toEqual(['1', '0', '1', '0', '0'])
  })

  registerHostedCanonProofs(
    () => ({ spaceId: authSpaceA, ownerUserId: authUserA, otherUserId: authUserB }),
    [ids.SPACE_A, ids.SPACE_B, ids.PROJECT_A, ids.PROJECT_B],
    () => tokenA,
  )

  test('CLI whoami prints the user, active space, and only that user memberships', async () => {
    recordSession.setToken(tokenB)
    const output: string[] = []
    await whoamiCommand({ log: (value) => output.push(value) })
    const shown = JSON.parse(output[0]!) as {
      user: { id: string }
      activeSpaceId: string
      memberships: { space_id: string }[]
    }
    expect(shown.user.id).toBe(authUserB)
    expect(shown.activeSpaceId).toBe(authSpaceB)
    expect(shown.memberships.map((row) => row.space_id)).toEqual([authSpaceB])
  })

  registerActiveSpaceProofs({
    actorUrl: () => actorUrl!,
    sessionB: () => ({ token: tokenB, userId: authUserB }),
    spaceB: () => authSpaceB,
    rememberedSpaceId: () => authSpaceA,
    outsiderSpaceId: ids.SPACE_B,
    password: SIGN_UP_AUTH.password,
    executeAsOwner: (sql) => succeeds('postgres', 'postgres', sql),
    setToken: (token) => recordSession.setToken(token),
    memberships: recordMemberships,
    switchSpace: switchRecordSpace,
  })

  test('a non-owner cannot invite into the active space', async () => {
    succeeds(
      'postgres',
      'postgres',
      `INSERT INTO membership (id,space_id,user_id,role,permission,created_at)
       VALUES ('01990000-0000-7000-8000-00000000013a','${authSpaceA}',
         (SELECT id FROM "user" WHERE email='${SIGN_UP_AUTH.emailRepair}'),'member','write',now());`,
    )
    await setActiveRecordSpaceForSession(
      actorUrl!,
      recordRequestHeaders({ bearerToken: repairToken }),
      authSpaceA,
    )
    recordSession.setToken(repairToken)
    await expect(
      inviteToRecordSpace('nobody@example.test', 'member', authSpaceA, invitationClient),
    ).rejects.toThrow('not allowed to invite users')
  })

  test('an admin may invite members but may not invite an owner', async () => {
    succeeds(
      'postgres',
      'postgres',
      `UPDATE membership SET role='admin'
       WHERE user_id=(SELECT id FROM "user" WHERE email='${SIGN_UP_AUTH.emailRepair}')
         AND space_id='${authSpaceA}';`,
    )
    recordSession.setToken(repairToken)
    await expect(
      inviteToRecordSpace('admin-sent@example.test', 'member', authSpaceA, invitationClient),
    ).resolves.toBeString()
    await expect(
      inviteToRecordSpace('admin-owner@example.test', 'owner', authSpaceA, invitationClient),
    ).rejects.toThrow('not allowed to invite a user with this role')
  })

  test('an owner may invite into a requested space that is not active', async () => {
    const membershipId = newRecordId()
    succeeds(
      'postgres',
      'postgres',
      `INSERT INTO membership (id,space_id,user_id,role,permission,created_at)
       VALUES ('${membershipId}','${authSpaceB}','${authUserA}','owner','write',now());`,
    )
    recordSession.setToken(tokenA)
    let invitationId = ''
    try {
      invitationId = await inviteToRecordSpace(
        'cross-space-invite@example.test',
        'member',
        authSpaceB,
        invitationClient,
      )
      const persistedSpace = succeeds(
        'postgres',
        'postgres',
        `SELECT space_id FROM invitation WHERE id='${invitationId}';`,
      )
      expect(persistedSpace).toBe(authSpaceB)
      expect(persistedSpace).not.toBe(authSpaceA)
    } finally {
      if (invitationId)
        succeeds('postgres', 'postgres', `DELETE FROM invitation WHERE id='${invitationId}';`)
      succeeds('postgres', 'postgres', `DELETE FROM membership WHERE id='${membershipId}';`)
    }
  })

  test('an owner does not list invitations they sent into their active space', async () => {
    recordSession.setToken(tokenA)
    const invited = await inviteToRecordSpace(
      'owner-sent@example.test',
      'member',
      authSpaceA,
      invitationClient,
    )
    expect((await pendingRecordInvitations()).map((row) => row.id)).not.toContain(invited)
  })

  test('organization invite and resend email the hosted link and renew seven-day expiry', async () => {
    recordSession.setToken(tokenA)
    const email = 'resend@example.test'
    const before = invitationEmails.length
    const invitation = await invitationAuth.api.createInvitation({
      headers: recordRequestHeaders({ bearerToken: tokenA }),
      body: { email, role: 'admin', organizationId: authSpaceA },
    })
    const firstTtl = Number(
      succeeds(
        'postgres',
        'postgres',
        `SELECT extract(epoch FROM (expires_at-created_at))::int FROM invitation WHERE id='${invitation.id}';`,
      ),
    )
    expect(firstTtl).toBeGreaterThan(604_790)
    expect(firstTtl).toBeLessThanOrEqual(604_800)
    await invitationAuth.api.createInvitation({
      headers: recordRequestHeaders({ bearerToken: tokenA }),
      body: { email, role: 'admin', organizationId: authSpaceA, resend: true },
    })
    expect(invitationEmails.slice(before)).toEqual([
      {
        to: email,
        invitationUrl: `https://hub.example.test/accept-invitation/${invitation.id}`,
        spaceName: 'Auth A',
        inviterName: 'Auth A',
        role: 'admin',
      },
      {
        to: email,
        invitationUrl: `https://hub.example.test/accept-invitation/${invitation.id}`,
        spaceName: 'Auth A',
        inviterName: 'Auth A',
        role: 'admin',
      },
    ])
    const renewedTtl = Number(
      succeeds(
        'postgres',
        'postgres',
        `SELECT extract(epoch FROM (expires_at-now()))::int FROM invitation WHERE id='${invitation.id}';`,
      ),
    )
    expect(renewedTtl).toBeGreaterThan(604_790)
    expect(renewedTtl).toBeLessThanOrEqual(604_800)
  })

  test('an expired pending invitation does not block re-inviting', async () => {
    recordSession.setToken(tokenA)
    const email = 'expired-reinvite@example.test'
    succeeds(
      'postgres',
      'postgres',
      `INSERT INTO invitation
        (id,space_id,email,inviter_id,role,status,expires_at,created_at)
       VALUES ('${newRecordId()}','${authSpaceA}','${email}','${authUserA}',
         'member','pending',now() - interval '1 day',now());`,
    )
    await expect(
      inviteToRecordSpace(email, 'member', authSpaceA, invitationClient),
    ).resolves.toBeString()
  })

  test('invitees see only their invitations and acceptance joins and switches space', async () => {
    const visibleToInvitee = psql(
      RECORD_ACTOR_ROLE,
      'actor-password',
      `SET app.user_id='${authUserB}'; SET app.space_id='${authSpaceB}';
       SELECT id FROM invitation ORDER BY id;`,
    )
    expect(visibleToInvitee.code, visibleToInvitee.stderr).toBe(0)
    expect(visibleToInvitee.stdout.split('\n')).toEqual(
      [
        ids.WRONG_EMAIL_INVITATION,
        ids.EXPIRED_INVITATION,
        ids.ACCEPTED_INVITATION,
        pendingInvitation,
      ]
        .filter((id) => id !== ids.WRONG_EMAIL_INVITATION)
        .sort(),
    )
    const visibleToOther = psql(
      RECORD_ACTOR_ROLE,
      'actor-password',
      `WITH settings AS MATERIALIZED (
         SELECT set_config('app.user_id',(SELECT id::text FROM "user" WHERE email='${SIGN_UP_AUTH.emailRepair}'),false),
                set_config('app.space_id','${repairSpace}',false)
       ) SELECT count(*) FROM settings, invitation;`,
    )
    expect(visibleToOther.code, visibleToOther.stderr).toBe(0)
    expect(visibleToOther.stdout).toBe('0')

    recordSession.setToken(tokenB)
    expect((await pendingRecordInvitations()).map((row) => row.id)).toEqual([pendingInvitation])
    await expect(acceptRecordInvitation(ids.WRONG_EMAIL_INVITATION)).rejects.toThrow()
    await expect(acceptRecordInvitation(ids.EXPIRED_INVITATION)).rejects.toThrow()
    await expect(acceptRecordInvitation(ids.ACCEPTED_INVITATION)).rejects.toThrow()

    expect(await acceptRecordInvitation(pendingInvitation)).toBe(authSpaceA)
    const session = await actorSession(tokenB)
    expect(session?.session.activeOrganizationId).toBe(authSpaceA)
    const joined = psql(
      RECORD_ACTOR_ROLE,
      'actor-password',
      `SET app.user_id='${authUserB}'; SET app.space_id='${authSpaceA}';
       SELECT role || '|' || permission FROM membership
         WHERE user_id='${authUserB}' AND space_id='${authSpaceA}';
       SELECT name FROM project WHERE id='${authProjectA}';`,
    )
    expect(joined.code, joined.stderr).toBe(0)
    expect(joined.stdout.split('\n')).toEqual(['member|write', 'auth-a-project'])

    recordSession.setToken(tokenA)
    const second = newRecordId()
    succeeds(
      'postgres',
      'postgres',
      `INSERT INTO invitation
        (id,space_id,email,inviter_id,role,status,expires_at,created_at)
       VALUES ('${second}','${authSpaceA}','${SIGN_UP_AUTH.emailB}','${authUserA}',
         'member','pending',now() + interval '1 day',now());`,
    )
    recordSession.setToken(tokenB)
    await expect(acceptRecordInvitation(second)).rejects.toThrow()
  })

  test('migrate is idempotent and record doctor diagnoses ownership', async () => {
    const before = await appliedRecordMigrationCount(ownerUrl!)
    await migratePostgres(ownerUrl!)
    const after = await appliedRecordMigrationCount(ownerUrl!)
    expect(after).toBe(before)
    expect(after).toBe(recordMigrationCount())

    recordSession.setToken(tokenB)
    const healthy = await diagnoseRecord({ recordUrl: actorUrl!, migrateUrl: ownerUrl! })
    expect(recordDoctorExitCode(healthy), JSON.stringify(healthy)).toBe(0)
    // The active space holds a seeded run, so a zero total means the space filter bound nothing.
    expect(healthy.find((check) => check.name === 'runs with no started_by')?.detail).toMatch(
      /^\d+\/[1-9]\d* /,
    )
    succeeds('postgres', 'postgres', 'ALTER SCHEMA public OWNER TO postgres;')
    try {
      const unhealthy = await diagnoseRecord({ recordUrl: actorUrl!, migrateUrl: ownerUrl! })
      expect(recordDoctorExitCode(unhealthy)).toBe(1)
      expect(unhealthy).toContainEqual({
        name: 'schema public owned by record_owner',
        status: 'fail',
        detail: 'schema public is not owned by record_owner',
        section: 'operator',
      })
    } finally {
      succeeds('postgres', 'postgres', `ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`)
    }
  })

  test('doctor fails and names project DELETE after that grant is revoked', async () => {
    recordSession.setToken(tokenB)
    succeeds(
      RECORD_OWNER_ROLE,
      'owner-password',
      `REVOKE DELETE ON project FROM ${RECORD_ACTOR_ROLE};`,
    )
    try {
      const unhealthy = await diagnoseRecord({ recordUrl: actorUrl!, migrateUrl: ownerUrl! })
      expect(recordDoctorExitCode(unhealthy)).toBe(1)
      const grants = unhealthy.find((check) => check.name === 'record_actor representative grants')
      expect(grants?.status).toBe('fail')
      expect(grants?.detail ?? '').toContain('project DELETE')
    } finally {
      succeeds(
        RECORD_OWNER_ROLE,
        'owner-password',
        `GRANT DELETE ON project TO ${RECORD_ACTOR_ROLE};`,
      )
    }
  })

  test('HTTP bearer round trip signs up, identifies, lists, and isolates runs', async () => {
    succeeds(
      'postgres',
      'postgres',
      `INSERT INTO invitation
        (id,space_id,email,inviter_id,role,status,expires_at,created_at)
       VALUES ('${newRecordId()}','${authSpaceA}','${ids.AUTH_EMAIL_HTTP}','${authUserA}',
         'member','pending',now() + interval '1 day',now());`,
    )
    const origin = process.env.BOTTEGA_RECORD_API_URL!
    const signup = await fetch(`${origin}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: ids.AUTH_EMAIL_HTTP,
        name: 'Auth HTTP',
        password: SIGN_UP_AUTH.password,
      }),
    })
    expect(signup.status).toBe(200)
    const created = (await signup.json()) as { token: string; user: { id: string } }
    expect(created.token).toBeString()

    const whoami = await fetch(`${origin}/v1/whoami`, {
      headers: { Authorization: `Bearer ${created.token}` },
    })
    expect(whoami.status).toBe(200)
    const identity = (await whoami.json()) as {
      user: { id: string }
      activeSpaceId: string
    }
    expect(identity.user.id).toBe(created.user.id)

    const httpProject = newRecordId()
    const httpRun = newRecordId()
    const httpRunOlder = newRecordId()
    const httpReview = newRecordId()
    const httpLens = newRecordId()
    const httpFinding = newRecordId()
    succeeds(
      'postgres',
      'postgres',
      `INSERT INTO project (id,space_id,name,key_prefixes,created_at)
           VALUES ('${httpProject}','${identity.activeSpaceId}','auth-http-project',ARRAY['HTTP'],now());
         INSERT INTO run (
           id,space_id,project_id,machine_id,started_by_user_id,started_at,agent,job,prompt_sha,
           prompt_bytes,prompt_head,probe,status,turn,no_failover,automatic_failover,
           work_preserved,created_at,updated_at
         ) VALUES
           ('${httpRun}','${identity.activeSpaceId}','${httpProject}','${ids.MACHINE_A}','${ids.USER_A}',now(),
            'proof','proof','http',1,'http',false,'ok',1,false,false,false,now(),now()),
           ('${httpRunOlder}','${identity.activeSpaceId}','${httpProject}','${ids.MACHINE_A}','${ids.USER_A}',now() - interval '1 minute',
            'proof','proof','older',1,'older',false,'ok',1,false,false,false,now(),now());
         INSERT INTO run_score (run_id,space_id,delivery,quality,fidelity,note,scored_at,scored_by,updated_at)
           VALUES ('${httpRun}','${identity.activeSpaceId}','full','right','faithful','good',now(),'architect',now());
         INSERT INTO review (id,space_id,project_id,machine_id,recorded_at,created_at,updated_at)
           VALUES ('${httpReview}','${identity.activeSpaceId}','${httpProject}','${ids.MACHINE_A}',now(),now(),now());
         INSERT INTO review_lens (id,space_id,review_id,run_id,machine_id,lens,agent,standards_read,files_covered,commands_run,could_not_verify,mcp_tools,docs_read,substitutes,created_at,updated_at)
           VALUES ('${httpLens}','${identity.activeSpaceId}','${httpReview}','${httpRun}','${ids.MACHINE_A}','correctness','proof','[]','[]','[]','[]','[]','[]','[]',now(),now());
         INSERT INTO review_finding (id,space_id,review_id,review_lens_id,machine_id,ordinal,severity,location,evidence,proposed_correction,created_at,updated_at)
           VALUES ('${httpFinding}','${identity.activeSpaceId}','${httpReview}','${httpLens}','${ids.MACHINE_A}',1,'major','file:1','evidence','fix',now(),now());`,
    )

    const ownRuns = await fetch(`${origin}/v1/runs`, {
      headers: { Authorization: `Bearer ${created.token}` },
    })
    expect(ownRuns.status).toBe(200)
    const ownPage = (await ownRuns.json()) as {
      items: { id: string; score: { delivery: string } | null }[]
    }
    expect(ownPage.items.find((run) => run.id === httpRun)?.score?.delivery).toBe('full')

    const runDetail = await fetch(`${origin}/v1/runs/${httpRun}`, {
      headers: { Authorization: `Bearer ${created.token}` },
    })
    expect(runDetail.status).toBe(200)
    expect(((await runDetail.json()) as { score: { note: string } }).score.note).toBe('good')

    const hiddenRun = await fetch(`${origin}/v1/runs/${authRunB}`, {
      headers: { Authorization: `Bearer ${created.token}` },
    })
    expect(hiddenRun.status).toBe(404)

    const reviewDetail = await fetch(`${origin}/v1/reviews/${httpReview}`, {
      headers: { Authorization: `Bearer ${created.token}` },
    })
    expect(reviewDetail.status).toBe(200)
    expect(
      ((await reviewDetail.json()) as { lenses: { findings: unknown[] }[] }).lenses[0]?.findings,
    ).toHaveLength(1)

    const firstPage = await fetch(`${origin}/v1/runs?limit=1`, {
      headers: { Authorization: `Bearer ${created.token}` },
    })
    const firstPayload = (await firstPage.json()) as {
      items: { id: string }[]
      nextCursor: string
    }
    const secondPage = await fetch(
      `${origin}/v1/runs?limit=1&before=${encodeURIComponent(firstPayload.nextCursor)}`,
      { headers: { Authorization: `Bearer ${created.token}` } },
    )
    const secondPayload = (await secondPage.json()) as { items: { id: string }[] }
    expect(firstPayload.items[0]?.id).not.toBe(secondPayload.items[0]?.id)

    const otherRuns = await fetch(`${origin}/v1/runs`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    })
    expect(otherRuns.status).toBe(200)
    expect(
      ((await otherRuns.json()) as { items: { id: string }[] }).items.some(
        (run) => run.id === httpRun,
      ),
    ).toBe(false)

    const snapshotHeaders = {
      Authorization: `Bearer ${created.token}`,
      'content-type': 'application/json',
      'x-record-space': identity.activeSpaceId,
    }
    for (const [machineId, payload] of [
      [ids.MACHINE_A, { version: 1 }],
      [ids.MACHINE_A, { version: 2 }],
      ['01990000-0000-7000-8000-000000000029', { version: 3 }],
    ] as const) {
      const response = await fetch(`${origin}/v1/snapshots/state`, {
        method: 'PUT',
        headers: snapshotHeaders,
        body: JSON.stringify({ machineId, payload }),
      })
      expect(response.status).toBe(200)
    }
    const otherSnapshot = await fetch(`${origin}/v1/snapshots/state`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${tokenB}`,
        'content-type': 'application/json',
        'x-record-space': authSpaceB,
      },
      body: JSON.stringify({ machineId: ids.MACHINE_A, payload: { hidden: true } }),
    })
    expect(otherSnapshot.status).toBe(200)
    const snapshots = await fetch(`${origin}/v1/snapshots`, {
      headers: { Authorization: `Bearer ${created.token}` },
    })
    expect(snapshots.status).toBe(200)
    const snapshotItems = (await snapshots.json()) as {
      items: Array<{ machineId: string; payload: Record<string, unknown> }>
    }
    expect(snapshotItems.items).toHaveLength(2)
    expect(snapshotItems.items.find((item) => item.machineId === ids.MACHINE_A)?.payload).toEqual({
      version: 2,
    })
    expect(snapshotItems.items.some((item) => item.payload.hidden === true)).toBe(false)
    await proveHostedDocs({ origin, token: created.token, otherToken: tokenB })
  })

  registerStaleMembershipProof({
    actorUrl: actorUrl!,
    password: SIGN_UP_AUTH.password,
    inviterId: () => authUserA,
    spaceId: () => authSpaceA,
    admin: (statement) => succeeds('postgres', 'postgres', statement),
  })

  registerRecordGrantProofs()
  registerSpaceAgentRlsProof(ids.SPACE_A, ids.SPACE_B)
  registerSpaceAgentServiceProof({
    actorUrl: actorUrl!,
    spaceA: ids.SPACE_A,
    spaceB: ids.SPACE_B,
    userId: ids.USER_A,
    otherUserId: ids.USER_B,
  })

  test('same-space SELECT remains visible', () => {
    const result = asSpace(
      RECORD_ACTOR_ROLE,
      'actor-password',
      ids.SPACE_A,
      `SELECT name FROM project WHERE id = '${ids.PROJECT_A}';`,
    )
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout.split('\n').at(-1)).toBe('alpha')
  })

  test('cross-space SELECT returns nothing', () => {
    const result = asSpace(
      RECORD_ACTOR_ROLE,
      'actor-password',
      ids.SPACE_A,
      `SELECT name FROM project WHERE id = '${ids.PROJECT_B}';`,
    )
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout.split('\n').at(-1)).toBe('')
  })

  test('member-space lens returns two spaces and excludes the third under FORCE RLS', () => {
    for (const role of [RECORD_ACTOR_ROLE, RECORD_OWNER_ROLE]) {
      const password = role === RECORD_ACTOR_ROLE ? 'actor-password' : 'owner-password'
      const result = asSpaces(
        role,
        password,
        ids.SPACE_A,
        [ids.SPACE_A, ids.SPACE_B],
        `SELECT name FROM project ORDER BY name;`,
      )
      expect(result.code, result.stderr).toBe(0)
      expect(result.stdout.split('\n')).toEqual(['alpha', 'alpha-two', 'beta'])
    }
  })

  test('a member-space set never authorizes a cross-space write', () => {
    const result = asSpaces(
      RECORD_ACTOR_ROLE,
      'actor-password',
      ids.SPACE_A,
      [ids.SPACE_A, ids.SPACE_B],
      `INSERT INTO project (id,space_id,name,created_at)
       VALUES ('01990000-0000-7000-8000-00000000002d','${ids.SPACE_B}','lens-write',now());`,
    )
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('violates row-level security policy')
  })

  test('a member-space set without one active space refuses writes', () => {
    const result = psql(
      RECORD_ACTOR_ROLE,
      'actor-password',
      `SET app.space_ids = '${ids.SPACE_A},${ids.SPACE_B}';
       INSERT INTO project (id,space_id,name,created_at)
       VALUES ('01990000-0000-7000-8000-00000000002e','${ids.SPACE_A}','set-only-write',now());`,
    )
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('violates row-level security policy')
  })

  test('removing a membership removes that space from the next derived lens read', () => {
    const lens = () =>
      psql(
        RECORD_ACTOR_ROLE,
        'actor-password',
        `SET app.user_id = '${ids.USER_A}';
         SELECT set_config('app.space_ids', COALESCE((
           SELECT string_agg(space_id::text, ',' ORDER BY space_id)
           FROM membership WHERE user_id='${ids.USER_A}'::uuid
         ), ''), false);
         SELECT name FROM project ORDER BY name;`,
      )
    const before = lens()
    expect(before.code, before.stderr).toBe(0)
    expect(before.stdout.split('\n').slice(1)).toEqual(['alpha', 'alpha-two', 'beta'])
    succeeds(
      'postgres',
      'postgres',
      `DELETE FROM membership WHERE user_id='${ids.USER_A}'::uuid AND space_id='${ids.SPACE_B}'::uuid;`,
    )
    const after = lens()
    expect(after.code, after.stderr).toBe(0)
    expect(after.stdout.split('\n').slice(1)).toEqual(['alpha', 'alpha-two'])
  })

  test('cross-space review graph reads return nothing', () => {
    for (const [table, id] of [
      ['review', ids.REVIEW_B],
      ['review_lens', '01990000-0000-7000-8000-00000000005b'],
      ['review_finding', '01990000-0000-7000-8000-00000000006b'],
    ]) {
      const result = asSpace(
        RECORD_ACTOR_ROLE,
        'actor-password',
        ids.SPACE_A,
        `SELECT id FROM ${table} WHERE id = '${id}';`,
      )
      expect(result.code, result.stderr).toBe(0)
      expect(result.stdout).toBe('')
    }
  })

  registerLandingEvidenceRlsProof()

  registerScoreRecordSyncProof(() => ({
    actorUrl: actorUrl!,
    actorRole: RECORD_ACTOR_ROLE,
    machineId: ids.MACHINE_A,
    userId: authUserA,
    spaceId: authSpaceA,
    otherSpaceId: authSpaceB,
    ...{ projectName: 'auth-a-project', projectId: authProjectA },
    projectSpace: authSpaceA,
    asSpace,
  }))

  registerQuestionTaskRecordSyncProof(() => ({
    actorRole: RECORD_ACTOR_ROLE,
    spaceId: authSpaceA,
    otherSpaceId: ids.SPACE_B,
    projectName: 'auth-a-project',
    projectId: authProjectA,
    signIn: () => recordSession.setToken(tokenA),
    asSpace,
    admin: (statement) => succeeds('postgres', 'postgres', statement),
  }))
  registerQuestionChangeFeedProof(() => ({
    actorRole: RECORD_ACTOR_ROLE,
    spaceId: authSpaceA,
    projectId: authProjectA,
    machineId: ids.MACHINE_A,
    signIn: () => recordSession.setToken(tokenA),
    asSpace,
    admin: (statement) => succeeds('postgres', 'postgres', statement),
  }))
  registerTaskFlowReadThroughTakeoverProof({
    urls: () => ({ actor: actorUrl!, auth: authUrl! }),
    spaceId: () => authSpaceA,
    projectId: () => authProjectA,
    token: () => tokenA,
    signIn: () => recordSession.setToken(tokenA),
    admin: (statement) => succeeds('postgres', 'postgres', statement),
  })

  test('same prefix is allowed in separate projects', () => {
    const rows = asSpace(
      RECORD_ACTOR_ROLE,
      'actor-password',
      ids.SPACE_A,
      'SELECT project_id, name, next FROM seq ORDER BY next;',
    )
    expect(rows.code, rows.stderr).toBe(0)
    expect(rows.stdout.split('\n')).toEqual([
      `${ids.PROJECT_A2}|task:DEV|12`,
      `${ids.PROJECT_A}|dev|21`,
      `${ids.PROJECT_A}|task:DEV|446`,
    ])
  })

  registerConnectionBudgetProof((source) => succeeds('postgres', 'postgres', source))
})
