// concern: postgres-schema-auth
/** Better Auth-owned record tables. Must not know local execution state or run phases. */
import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core'
import {
  inviteePolicies,
  MEMBERSHIP_ROLES,
  RECORD_AUTH_ROLE,
  space,
  spaceIdentity,
  tenantPolicies,
  user,
} from './schema.ts'

const identity = () => uuid('id').primaryKey()

export const apikey = pgTable.withRLS(
  'apikey',
  {
    id: identity(),
    configId: text('config_id').notNull().default('default'),
    name: text(),
    start: text(),
    referenceId: uuid('reference_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    prefix: text(),
    key: text().notNull(),
    refillInterval: integer('refill_interval'),
    refillAmount: integer('refill_amount'),
    lastRefillAt: timestamp('last_refill_at', { withTimezone: true }),
    enabled: boolean().default(true),
    rateLimitEnabled: boolean('rate_limit_enabled').default(true),
    rateLimitTimeWindow: integer('rate_limit_time_window').default(86_400_000),
    rateLimitMax: integer('rate_limit_max').default(10),
    requestCount: integer('request_count').default(0),
    remaining: integer(),
    lastRequest: timestamp('last_request', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    permissions: text(),
    metadata: text(),
  },
  (table) => [
    index('apikey_config_id_idx').on(table.configId),
    index('apikey_reference_id_idx').on(table.referenceId),
    index('apikey_key_idx').on(table.key),
    pgPolicy('apikey_auth_all', {
      for: 'all',
      to: RECORD_AUTH_ROLE,
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
)

export const session = pgTable(
  'session',
  {
    id: identity(),
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    token: text().notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    activeSpaceId: uuid('active_space_id').references(() => space.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [index('session_user_id_idx').on(table.userId)],
)

export const account = pgTable(
  'account',
  {
    id: identity(),
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at', { withTimezone: true }),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at', { withTimezone: true }),
    scope: text(),
    idToken: text('id_token'),
    password: text(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [index('account_user_id_idx').on(table.userId)],
)

export const verification = pgTable('verification', {
  id: identity(),
  identifier: text().notNull(),
  value: text().notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }),
})

export const rateLimit = pgTable('rate_limit', {
  id: identity(),
  key: text().notNull().unique(),
  count: integer().notNull(),
  lastRequest: bigint('last_request', { mode: 'number' }).notNull(),
})

export const invitation = pgTable.withRLS(
  'invitation',
  {
    id: identity(),
    spaceId: spaceIdentity(),
    email: text().notNull(),
    inviterId: uuid('inviter_id')
      .notNull()
      .references(() => user.id),
    role: text(),
    status: text().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    check(
      'invitation_role_check',
      sql`${table.role} IS NULL OR ${table.role} IN ${MEMBERSHIP_ROLES}`,
    ),
    index('invitation_space_id_idx').on(table.spaceId),
    index('invitation_email_idx').on(table.email),
    ...tenantPolicies('invitation', table.spaceId),
    ...inviteePolicies('invitation', table.email),
    pgPolicy('invitation_auth_all', {
      for: 'all',
      to: RECORD_AUTH_ROLE,
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
)
