// concern: record-auth
/** Owns record identity, bearer sessions, and personal-space repair. Must not know run phases. */

import { isDeepStrictEqual } from 'node:util'
import { apiKey } from '@better-auth/api-key'
import { drizzleAdapter } from '@better-auth/drizzle-adapter/relations-v2'
import { APIError, betterAuth } from 'better-auth'
import { bearer, organization } from 'better-auth/plugins'
import { SQL } from 'bun'
import { drizzle } from 'drizzle-orm/bun-sql'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  membership,
  newRecordId,
  recordJsonbValue,
  space,
  user,
} from '../../../shared/record/schema.ts'
import {
  account,
  apikey,
  invitation,
  rateLimit,
  session,
  verification,
} from '../../../shared/record/schema-auth.ts'
import { recordServiceUrl } from '../../../shared/record/service-connection.ts'
import { RECORD_SIGN_IN_REMEDY } from '../../../shared/record-remedies.ts'
import { sendEmailVerificationEmail } from '../mail/email-verification-mailer.ts'
import { sendRecordInvitationEmail } from '../mail/invitation-mailer.ts'
import { sendPasswordResetEmail } from '../mail/password-reset-mailer.ts'
import { ensureMemberConfigRemovalSafe } from './record-config-access-removal.ts'
import { RECORD_INVITATION_EXPIRES_IN_SECONDS } from './record-invitation.ts'
import { keepOwnerWrite } from './record-member-permission.ts'
import { activeMembershipSpace } from './record-membership.ts'
import { RECORD_POOL_IDLE_TIMEOUT_SECONDS, recordPool } from './record-pool.ts'

export * from './record-token-key.ts'
export { activeMembershipSpace }

import { isTrialSpaceMetadata } from './record-trial-space.ts'

export const RECORD_SIGN_UP_INVITATION_REQUIRED = `Record sign-up is by invitation only; ask a record space owner to run \`${PLATFORM_SLUG} record space invite --email <email>\`.`

type RecordAuthEnvironment = Record<string, string | undefined>

function recordAuthClients(url: string, authDatabaseUrl: string | undefined) {
  const client = new SQL(recordServiceUrl(url), {
    max: 1,
    idleTimeout: RECORD_POOL_IDLE_TIMEOUT_SECONDS,
  })
  const authClient = authDatabaseUrl
    ? new SQL(recordServiceUrl(authDatabaseUrl), {
        max: 1,
        idleTimeout: RECORD_POOL_IDLE_TIMEOUT_SECONDS,
      })
    : client
  return { client, authClient }
}

function withRecordAuthClose<Auth extends object>(auth: Auth, client: SQL, authClient: SQL) {
  return Object.assign(auth, {
    close: async () => {
      await client.close()
      if (authClient !== client) await authClient.close()
    },
  })
}

export function recordAllowedOrigins(environment: RecordAuthEnvironment = process.env): string[] {
  const configured = environment.RECORD_API_ALLOWED_ORIGINS
  if (configured === undefined) return []
  const origins = configured.split(',').map((value) => value.trim())
  if (origins.some((value) => !value))
    throw new Error('RECORD_API_ALLOWED_ORIGINS must contain comma-separated origins')
  for (const origin of origins) {
    let parsed: URL
    try {
      parsed = new URL(origin)
    } catch {
      throw new Error(`RECORD_API_ALLOWED_ORIGINS contains an invalid origin: ${origin}`)
    }
    if (parsed.origin !== origin)
      throw new Error(`RECORD_API_ALLOWED_ORIGINS contains an invalid origin: ${origin}`)
  }
  return origins
}

export type PersonalSpace = { id: string; name: string; slug: string }
export type PersonalSpacePort = {
  find(userId: string): Promise<PersonalSpace | null>
  create(input: PersonalSpace & { userId: string; membershipId: string }): Promise<PersonalSpace>
}

export type SessionSpaceFacts = {
  rememberedSpaceId: string | null
  personalSpaceId: string
  membershipSpaceIds: string[]
}

/** Memberships are ordered oldest first by the adapter. */
export function sessionSpace(facts: SessionSpaceFacts): string {
  if (facts.rememberedSpaceId && facts.membershipSpaceIds.includes(facts.rememberedSpaceId))
    return facts.rememberedSpaceId
  return (
    facts.membershipSpaceIds.find((spaceId) => spaceId !== facts.personalSpaceId) ??
    facts.personalSpaceId
  )
}

/** The same decision runs after signup and before every session, making interrupted provisioning repairable. */
export async function ensurePersonalSpace(
  userId: string,
  port: PersonalSpacePort,
): Promise<PersonalSpace> {
  const existing = await port.find(userId)
  if (existing) return existing
  return port.create({
    id: newRecordId(),
    userId,
    membershipId: newRecordId(),
    name: userId,
    slug: `user-${userId}`,
  })
}

export type SpaceBuiltInsPort = {
  ensure(input: {
    url: string
    userId: string
    spaceId: string
    spaceIds: string[]
  }): Promise<unknown>
}

export const noSpaceBuiltIns: SpaceBuiltInsPort = {
  ensure: async () => {},
}

function personalSpacePort(
  url: string,
  client: SQL,
  builtIns: SpaceBuiltInsPort,
): PersonalSpacePort {
  const install = async (userId: string, personal: PersonalSpace) => {
    await builtIns.ensure({ url, userId, spaceId: personal.id, spaceIds: [personal.id] })
    return personal
  }
  return {
    async find(userId) {
      const personal = await client.begin(async (tx) => {
        await tx`SELECT set_config('app.user_id', ${userId}, true)`
        const rows = await tx`
          SELECT s.id, s.name, s.slug
          FROM "user" u
          LEFT JOIN space s ON s.id=u.personal_space_id
          LEFT JOIN membership m ON m.space_id=s.id AND m.user_id=u.id
          WHERE u.id=${userId}::uuid
            AND m.id IS NOT NULL
        `
        const row = rows[0]
        if (!row?.id) return null
        return { id: String(row.id), name: String(row.name), slug: String(row.slug) }
      })
      return personal ? install(userId, personal) : null
    },
    async create(input) {
      const personal = await client.begin(async (tx) => {
        const users = await tx`
          SELECT name, personal_space_id FROM "user" WHERE id=${input.userId}::uuid FOR UPDATE
        `
        const owner = users[0]
        if (!owner) throw new Error(`record user is absent: ${input.userId}`)
        if (owner.personal_space_id) {
          await tx`SELECT set_config('app.user_id', ${input.userId}, true)`
          await tx`SELECT set_config('app.space_id', ${String(owner.personal_space_id)}, true)`
          const existing = await tx`
            SELECT id, name, slug FROM space WHERE id=${String(owner.personal_space_id)}::uuid
          `
          if (existing[0]) {
            await tx`
              INSERT INTO membership (id,space_id,user_id,role,permission,config_access,created_at)
              VALUES (${input.membershipId}::uuid, ${String(owner.personal_space_id)}::uuid,
                ${input.userId}::uuid, 'owner', 'write', true, now())
              ON CONFLICT (space_id,user_id) DO UPDATE SET role='owner', permission='write', config_access=true
            `
            return {
              id: String(existing[0].id),
              name: String(existing[0].name),
              slug: String(existing[0].slug),
            }
          }
        }
        await tx`SELECT set_config('app.user_id', ${input.userId}, true)`
        await tx`SELECT set_config('app.space_id', ${input.id}, true)`
        await tx`
          INSERT INTO space (id,name,slug,created_at)
          VALUES (${input.id}::uuid, ${String(owner.name)}, ${input.slug}, now())
        `
        await tx`
          INSERT INTO membership (id,space_id,user_id,role,permission,config_access,created_at)
          VALUES (${input.membershipId}::uuid, ${input.id}::uuid, ${input.userId}::uuid, 'owner', 'write', true, now())
        `
        await tx`
          UPDATE "user" SET personal_space_id=${input.id}::uuid, updated_at=now()
          WHERE id=${input.userId}::uuid
        `
        return { id: input.id, name: String(owner.name), slug: input.slug }
      })
      return install(input.userId, personal)
    },
  }
}

async function sessionSpaceForUser(client: SQL, userId: string, personalSpaceId: string) {
  return client.begin(async (tx) => {
    await tx`SELECT set_config('app.user_id', ${userId}, true)`
    const users = await tx`
      SELECT last_active_space_id FROM "user" WHERE id=${userId}::uuid
    `
    const memberships = await tx`
      SELECT space_id FROM membership WHERE user_id=${userId}::uuid
      ORDER BY created_at, id
    `
    return sessionSpace({
      rememberedSpaceId: users[0]?.last_active_space_id
        ? String(users[0].last_active_space_id)
        : null,
      personalSpaceId,
      membershipSpaceIds: memberships.map((row: Record<string, unknown>) => String(row.space_id)),
    })
  })
}

async function rememberSessionSpace(
  client: SQL,
  userId: string,
  activeSpaceId: string | null,
): Promise<void> {
  await client.begin(async (tx) => {
    await tx`SELECT set_config('app.user_id', ${userId}, true)`
    await tx`SELECT set_config('app.space_id', ${activeSpaceId ?? ''}, true)`
    await tx`
      UPDATE "user" SET last_active_space_id=${activeSpaceId}::uuid, updated_at=now()
      WHERE id=${userId}::uuid
    `
  })
}

export function rememberedSessionSpaceWrite(updated: {
  activeOrganizationId?: unknown
}): { activeSpaceId: string } | null {
  return typeof updated.activeOrganizationId === 'string'
    ? { activeSpaceId: updated.activeOrganizationId }
    : null
}

function recordAuthPresentation(environment: RecordAuthEnvironment) {
  const hubUrl = environment.RECORD_HUB_URL
  const trustedOrigins = recordAllowedOrigins(environment)
  if (hubUrl && !trustedOrigins.includes(new URL(hubUrl).origin))
    trustedOrigins.push(new URL(hubUrl).origin)
  return {
    trustedOrigins,
    cookieDomain: environment.RECORD_AUTH_COOKIE_DOMAIN,
    hubUrl,
  }
}

function recordOrganizationHooks(url: string, authClient: SQL, builtIns: SpaceBuiltInsPort) {
  return {
    beforeUpdateOrganization: async ({
      organization,
      member,
    }: {
      organization: { metadata?: Record<string, unknown> }
      member: { organizationId: string }
    }) => {
      if (!Object.hasOwn(organization, 'metadata')) return
      const rows =
        await authClient`SELECT metadata FROM space WHERE id=${member.organizationId}::uuid`
      refuseTrialMarkerUpdate(rows[0]?.metadata, organization.metadata)
    },
    beforeRemoveMember: async ({
      member,
      organization,
    }: {
      member: { userId: string }
      organization: { id: string }
    }) => {
      await ensureMemberConfigRemovalSafe({ url, spaceId: organization.id, userId: member.userId })
    },
    afterUpdateMemberRole: async ({ member }: { member: { id: string; role: string } }) => {
      await keepOwnerWrite(authClient, member)
    },
    afterCreateOrganization: async ({
      organization: created,
      user: owner,
    }: {
      organization: { id: string }
      user: { id: string }
    }) => {
      await markCreatedSpaceOwner(authClient, created, owner)
      await builtIns.ensure({
        url,
        userId: owner.id,
        spaceId: created.id,
        spaceIds: [created.id],
      })
    },
  }
}

export function refuseTrialMarkerUpdate(current: unknown, replacement: unknown): void {
  const trial = (value: unknown) =>
    isTrialSpaceMetadata(recordJsonbValue(value))
      ? (recordJsonbValue(value) as { trial: Record<string, unknown> }).trial
      : undefined
  if (!isDeepStrictEqual(trial(current), trial(replacement))) {
    throw new APIError('BAD_REQUEST', {
      message: 'metadata.trial is immutable; create a new trial space instead',
    })
  }
}

function recordDatabaseHooks(client: SQL, personalSpaces: ReturnType<typeof personalSpacePort>) {
  return {
    user: {
      create: {
        // Better Auth documents no personal-organization convention; the record repairs it here.
        after: async (created: { id: string }) => {
          await ensurePersonalSpace(created.id, personalSpaces)
        },
      },
    },
    session: {
      create: {
        before: async (created: { userId: string }) => {
          const personal = await ensurePersonalSpace(created.userId, personalSpaces)
          const activeSpaceId = await sessionSpaceForUser(client, created.userId, personal.id)
          return { data: { ...created, activeOrganizationId: activeSpaceId } }
        },
      },
      update: {
        after: async (updated: { userId: string; activeOrganizationId?: unknown }) => {
          const write = rememberedSessionSpaceWrite(updated)
          if (write) await rememberSessionSpace(client, updated.userId, write.activeSpaceId)
        },
      },
    },
  }
}

async function markCreatedSpaceOwner(
  client: SQL,
  created: { id: string },
  owner: { id: string },
): Promise<void> {
  const memberships = await client`
    UPDATE membership SET role='owner', permission='write', config_access=true
    WHERE space_id=${created.id}::uuid AND user_id=${owner.id}::uuid
    RETURNING id
  `
  if (memberships.length !== 1)
    throw new Error(
      `creating owner's membership was not found for space ${created.id} and user ${owner.id}`,
    )
}

type ResetPasswordSender = typeof sendPasswordResetEmail
type EmailVerificationSender = typeof sendEmailVerificationEmail
type InvitationSender = typeof sendRecordInvitationEmail

function invitationOnlySignUp(client: SQL) {
  return Object.assign(
    async (input: unknown) => {
      const context = input as { path?: string; body?: Record<string, unknown> }
      if (context.path !== '/sign-up/email') return
      const candidateEmail =
        typeof context.body?.email === 'string' ? context.body.email.trim().toLowerCase() : ''
      const rows = await client`SELECT public.invitation_open_for(${candidateEmail}) AS invited`
      if (rows[0]?.invited !== true)
        throw APIError.from('FORBIDDEN', {
          code: 'SIGN_UP_REQUIRES_INVITATION',
          message: RECORD_SIGN_UP_INVITATION_REQUIRED,
        })
    },
    { options: {} },
  )
}

function recordEmailOptions(
  hubUrl: string | undefined,
  environment: RecordAuthEnvironment,
  sendReset: ResetPasswordSender,
  sendVerification: EmailVerificationSender,
) {
  return {
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 12,
      sendResetPassword: async ({
        user: resetUser,
        token,
      }: {
        user: { email: string }
        token: string
        url: string
      }) => {
        if (!hubUrl)
          throw new Error(
            'RECORD_HUB_URL is required for password reset links; set it to the hosted hub origin',
          )
        const resetUrl = new URL('/reset-password', hubUrl)
        resetUrl.searchParams.set('token', token)
        await sendReset({ to: resetUser.email, resetUrl: resetUrl.href }, environment)
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      sendVerificationEmail: async ({
        user: verificationUser,
        url: verifyUrl,
      }: {
        user: { email: string }
        url: string
        token: string
      }) => {
        let verificationUrl = verifyUrl
        if (hubUrl) {
          const callbackUrl = new URL('/sign-in', hubUrl)
          callbackUrl.searchParams.set('verified', '1')
          const rewrittenUrl = new URL(verifyUrl)
          rewrittenUrl.searchParams.set('callbackURL', callbackUrl.href)
          verificationUrl = rewrittenUrl.href
        }
        await sendVerification(
          { to: verificationUser.email, verifyUrl: verificationUrl },
          environment,
        )
      },
    },
  }
}

export function recordAuth(
  url: string,
  environment: RecordAuthEnvironment,
  authDatabaseUrl: string | undefined,
  sendReset: ResetPasswordSender | undefined,
  sendInvitation: InvitationSender | undefined,
  builtIns: SpaceBuiltInsPort,
  sendVerification?: EmailVerificationSender,
) {
  sendReset ??= sendPasswordResetEmail
  sendInvitation ??= sendRecordInvitationEmail
  sendVerification ??= sendEmailVerificationEmail
  const secret = environment.BETTER_AUTH_SECRET
  if (!secret) throw new Error('BETTER_AUTH_SECRET is required for record authentication')
  const { trustedOrigins, cookieDomain, hubUrl } = recordAuthPresentation(environment)
  // Auth instances are short-lived at the CLI boundary; a one-connection pool keeps repeated
  // commands from reserving the database's entire connection budget before garbage collection.
  const { client, authClient } = recordAuthClients(url, authDatabaseUrl)
  const personalSpaces = personalSpacePort(url, client, builtIns)
  const auth = betterAuth({
    secret,
    ...(trustedOrigins.length ? { trustedOrigins } : {}),
    database: drizzleAdapter(drizzle({ client: authClient }), {
      provider: 'pg',
      schema: {
        user,
        session,
        account,
        verification,
        rateLimit,
        apikey,
        space,
        membership,
        invitation,
      },
    }),
    ...recordEmailOptions(hubUrl, environment, sendReset, sendVerification),
    rateLimit: {
      enabled: true,
      window: 10,
      max: 100,
      storage: 'database',
      customRules: { '/request-password-reset': { window: 60 * 60, max: 5 } },
      modelName: 'rateLimit',
      fields: { key: 'key', count: 'count', lastRequest: 'lastRequest' },
    },
    hooks: { before: invitationOnlySignUp(client) },
    user: { modelName: 'user' },
    session: { modelName: 'session' },
    account: { modelName: 'account' },
    verification: { modelName: 'verification' },
    advanced: {
      database: { generateId: () => newRecordId() },
      ...(cookieDomain
        ? { crossSubDomainCookies: { enabled: true, domain: cookieDomain }, useSecureCookies: true }
        : {}),
      ipAddress: { ipAddressHeaders: ['fly-client-ip'] },
    },
    plugins: [
      organization({
        invitationExpiresIn: RECORD_INVITATION_EXPIRES_IN_SECONDS,
        // Invitation ids are unguessable and are delivered only in the invitation email.
        requireEmailVerificationOnInvitation: false,
        organizationHooks: recordOrganizationHooks(url, authClient, builtIns),
        sendInvitationEmail: async ({ id, email, organization: invitedSpace, inviter, role }) => {
          if (!hubUrl)
            throw new Error(
              'RECORD_HUB_URL is required for invitation links; set it to the hosted hub origin',
            )
          const invitationUrl = new URL(`/accept-invitation/${id}`, hubUrl)
          await sendInvitation(
            {
              to: email,
              invitationUrl: invitationUrl.href,
              spaceName: invitedSpace.name,
              inviterName: inviter.user.name,
              role,
            },
            environment,
          )
        },
        schema: {
          organization: { modelName: 'space' },
          member: {
            modelName: 'membership',
            fields: { organizationId: 'spaceId' },
            additionalFields: {
              permission: { type: 'string', required: true, defaultValue: 'write', input: false },
              configAccess: { type: 'boolean', required: true, defaultValue: false, input: false },
            },
          },
          invitation: { modelName: 'invitation', fields: { organizationId: 'spaceId' } },
          session: { fields: { activeOrganizationId: 'activeSpaceId' } },
        },
      }),
      recordApiKeyPlugin(),
      bearer(),
    ],
    databaseHooks: recordDatabaseHooks(client, personalSpaces),
  })
  return withRecordAuthClose(auth, client, authClient)
}

function recordApiKeyPlugin() {
  return apiKey({
    rateLimit: { enabled: false },
    keyExpiration: { defaultExpiresIn: null },
    enableMetadata: true,
    enableSessionForAPIKeys: false,
  })
}

export type RecordIdentity = {
  user: Record<string, unknown> & { id: string }
  activeSpaceId: string | null
  personalSpaceId: string | null
  memberships: Record<string, unknown>[]
  machine?: string
}

export function recordIdentityFromRows(
  user: Record<string, unknown> & { id: string },
  activeSpaceId: string | null,
  personalSpaceId: string | null,
  memberships: Record<string, unknown>[],
): RecordIdentity {
  return {
    user,
    activeSpaceId: activeMembershipSpace(
      activeSpaceId,
      memberships.map((row) => String(row.space_id)),
    ),
    personalSpaceId,
    memberships,
  }
}

export async function recordIdentity(
  url: string,
  user: Record<string, unknown> & { id: string },
  activeSpaceId: string | null,
): Promise<RecordIdentity> {
  return recordPool(url).begin(async (tx) => {
    await tx`SELECT set_config('app.user_id', ${user.id}, true)`
    await tx`SELECT set_config('app.space_id', ${activeSpaceId ?? ''}, true)`
    const users = await tx`SELECT personal_space_id FROM "user" WHERE id=${user.id}::uuid`
    const personalSpaceId = users[0]?.personal_space_id ? String(users[0].personal_space_id) : null
    const memberships = await tx`
        SELECT s.id AS space_id, s.name, s.slug, m.role, m.permission
        FROM membership m JOIN space s ON s.id=m.space_id
        WHERE m.user_id=${user.id}::uuid ORDER BY s.slug
      `
    return recordIdentityFromRows(user, activeSpaceId, personalSpaceId, [...memberships])
  })
}

export async function recordApiKeyIdentity(
  url: string,
  key: {
    name?: string | null
    referenceId: string
    metadata?: unknown
  },
): Promise<RecordIdentity | null> {
  const metadata = key.metadata
  if (!metadata || typeof metadata !== 'object') return null
  const machineId = Reflect.get(metadata, 'machineId')
  const spaceId = Reflect.get(metadata, 'spaceId')
  if (
    typeof machineId !== 'string' ||
    typeof spaceId !== 'string' ||
    key.name !== `machine:${machineId}`
  )
    return null
  const users = await recordPool(url)`SELECT * FROM "user" WHERE id=${key.referenceId}::uuid`
  const row = users[0]
  if (!row) return null
  const user = Object.fromEntries(
    Object.entries(row).map(([name, value]) => [name, value]),
  ) as Record<string, unknown> & { id: string }
  user.id = String(row.id)
  return { ...(await recordIdentity(url, user, spaceId)), machine: key.name }
}

export async function setActiveRecordSpaceForSession(
  url: string,
  headers: Headers,
  spaceId: string,
): Promise<void> {
  const auth = recordAuth(url, process.env, undefined, undefined, undefined, noSpaceBuiltIns)
  try {
    const current = await auth.api.getSession({ headers })
    if (!current) throw new Error(RECORD_SIGN_IN_REMEDY)
    await recordPool(url).begin(async (tx) => {
      await tx`SELECT set_config('app.user_id', ${current.user.id}, true)`
      await tx`SELECT set_config('app.space_id', ${spaceId}, true)`
      const memberships = await tx`
          SELECT 1 FROM membership WHERE user_id=${current.user.id}::uuid AND space_id=${spaceId}::uuid
        `
      if (memberships.length !== 1)
        throw new Error(`record user is not a member of space ${spaceId}`)
      await tx`
          UPDATE session SET active_space_id=${spaceId}::uuid, updated_at=now()
          WHERE id=${current.session.id}::uuid
        `
      await tx`
          UPDATE "user" SET last_active_space_id=${spaceId}::uuid, updated_at=now()
          WHERE id=${current.user.id}::uuid
        `
    })
  } finally {
    await auth.close()
  }
}
