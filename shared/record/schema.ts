import { type SQL, sql } from 'drizzle-orm'
import {
  type AnyPgColumn,
  bigint,
  boolean,
  bytea,
  check,
  customType,
  foreignKey,
  jsonb,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core'

export { newRecordId } from '../record-id.ts'
/** Stable id and application-owned name for the platform tenant. */
export const PLATFORM_SPACE_ID = '01990000-0000-7000-8000-000000000001' as const
export const RECORD_OWNER_ROLE = 'record_owner' as const
export const RECORD_AUTH_ROLE = 'record_auth' as const
export const RECORD_ACTOR_ROLE = 'record_actor' as const
export const RECORD_PUBLIC_ROLE = 'record_public' as const
export const RECORD_READER_ROLE = 'record_reader' as const
export const MEMBERSHIP_ROLES = ['owner', 'admin', 'member'] as const
export const MEMBERSHIP_PERMISSIONS = ['read', 'write'] as const

const identity = () => uuid('id').primaryKey()
export const recordJsonbValue = (value: unknown): unknown =>
  typeof value === 'string' ? JSON.parse(value) : value
const recordJsonb = customType<{ data: unknown; driverData: unknown; driverOutput: unknown }>({
  dataType: () => 'jsonb',
  codec: 'jsonb',
  toDriver: recordJsonbValue,
  fromDriver: recordJsonbValue,
})
export const spaceIdentity = () =>
  uuid('space_id')
    .notNull()
    .references(() => space.id)

/** Require the bound actor to hold write permission for a row's space. */
export const writeMembershipPredicate = (owner: AnyPgColumn) => {
  const actor = sql`nullif(current_setting('app.user_id', true), '')::uuid`
  return sql`EXISTS (
    SELECT 1 FROM membership m
    WHERE m.space_id = ${owner}
      AND m.user_id = ${actor}
      AND m.permission = 'write'
  )`
}

export const tenantPolicies = (table: string, owner: AnyPgColumn, deleteCapability?: SQL) => {
  const ownsRow = sql`${owner} = nullif(current_setting('app.space_id', true), '')::uuid`
  const mayWrite = writeMembershipPredicate(owner)
  const readsRow = sql`${ownsRow} OR ${owner} = ANY(
    string_to_array(nullif(current_setting('app.space_ids', true), ''), ',')::uuid[]
  )`
  const writesRow = sql`(${ownsRow}) AND (${mayWrite})`
  const deletesRow = deleteCapability
    ? sql`(${writesRow}) OR ((${ownsRow}) AND (${deleteCapability}))`
    : writesRow
  return [
    pgPolicy(`${table}_space_select`, { for: 'select', using: readsRow }),
    pgPolicy(`${table}_space_insert`, { for: 'insert', withCheck: writesRow }),
    pgPolicy(`${table}_space_update`, {
      for: 'update',
      using: writesRow,
      withCheck: writesRow,
    }),
    pgPolicy(`${table}_space_delete`, { for: 'delete', using: deletesRow }),
  ]
}

export const space = pgTable.withRLS(
  'space',
  {
    id: identity(),
    name: text().notNull().unique(),
    slug: text().notNull().unique(),
    logo: text(),
    metadata: recordJsonb(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (table) => {
    // Space creation precedes membership, so its hand-written writes cannot require one.
    const currentSpace = sql`nullif(current_setting('app.space_id', true), '')::uuid`
    const currentUser = sql`nullif(current_setting('app.user_id', true), '')::uuid`
    return [
      pgPolicy('space_space_select', {
        for: 'select',
        using: sql`${table.id} = ${currentSpace} OR EXISTS (
          SELECT 1 FROM membership m WHERE m.space_id = ${table.id} AND m.user_id = ${currentUser}
        )`,
      }),
      pgPolicy('space_space_insert', {
        for: 'insert',
        withCheck: sql`${table.id} = ${currentSpace}`,
      }),
      pgPolicy('space_space_update', {
        for: 'update',
        using: sql`${table.id} = ${currentSpace}`,
        withCheck: sql`${table.id} = ${currentSpace}`,
      }),
      pgPolicy('space_space_delete', { for: 'delete', using: sql`${table.id} = ${currentSpace}` }),
      pgPolicy('space_auth_all', {
        for: 'all',
        to: RECORD_AUTH_ROLE,
        using: sql`true`,
        withCheck: sql`true`,
      }),
      pgPolicy('space_owner_select', {
        for: 'select',
        to: RECORD_OWNER_ROLE,
        using: sql`jsonb_typeof(${table.metadata}->'trial') = 'object'`,
      }),
    ]
  },
)

export const user = pgTable('user', {
  id: identity(),
  email: text().notNull().unique(),
  name: text().notNull(),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: text(),
  personalSpaceId: uuid('personal_space_id').references(() => space.id, { onDelete: 'set null' }),
  lastActiveSpaceId: uuid('last_active_space_id').references(() => space.id, {
    onDelete: 'set null',
  }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const inviteePolicies = (table: string, email: AnyPgColumn) => {
  const ownsInvitation = sql`lower(${email}) = (
    SELECT lower(u.email) FROM "user" u
    WHERE u.id = nullif(current_setting('app.user_id', true), '')::uuid
  )`
  return [
    pgPolicy(`${table}_invitee_select`, { for: 'select', using: ownsInvitation }),
    pgPolicy(`${table}_invitee_update`, {
      for: 'update',
      using: ownsInvitation,
      withCheck: ownsInvitation,
    }),
  ]
}

export const membership = pgTable.withRLS(
  'membership',
  {
    id: identity(),
    spaceId: spaceIdentity(),
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id),
    role: text().notNull(),
    permission: text().notNull().default('write'),
    configAccess: boolean('config_access').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (table) => {
    const currentSpace = sql`nullif(current_setting('app.space_id', true), '')::uuid`
    const currentUser = sql`nullif(current_setting('app.user_id', true), '')::uuid`
    return [
      unique('membership_space_user_unique').on(table.spaceId, table.userId),
      check('membership_role_check', sql`${table.role} IN ${MEMBERSHIP_ROLES}`),
      check('membership_permission_check', sql`${table.permission} IN ${MEMBERSHIP_PERMISSIONS}`),
      pgPolicy('membership_space_select', {
        for: 'select',
        using: sql`${table.spaceId} = ${currentSpace} OR ${table.userId} = ${currentUser}`,
      }),
      pgPolicy('membership_owner_select', {
        for: 'select',
        to: RECORD_OWNER_ROLE,
        using: sql`true`,
      }),
      pgPolicy('membership_space_insert', {
        for: 'insert',
        withCheck: sql`${table.spaceId} = ${currentSpace} AND ${table.userId} = ${currentUser}`,
      }),
      pgPolicy('membership_space_update', {
        for: 'update',
        using: sql`${table.spaceId} = ${currentSpace} AND record_membership_admin(${table.spaceId})`,
        withCheck: sql`${table.spaceId} = ${currentSpace} AND record_membership_admin(${table.spaceId})`,
      }),
      pgPolicy('membership_space_delete', {
        for: 'delete',
        using: sql`${table.spaceId} = ${currentSpace} AND record_membership_admin(${table.spaceId})`,
      }),
      pgPolicy('membership_auth_all', {
        for: 'all',
        to: RECORD_AUTH_ROLE,
        using: sql`true`,
        withCheck: sql`true`,
      }),
    ]
  },
)

export const machine = pgTable('machine', {
  id: identity(),
  userId: uuid('user_id')
    .notNull()
    .references(() => user.id),
  name: text().notNull(),
  registeredAt: timestamp('registered_at', { withTimezone: true }).notNull(),
  lastSeen: timestamp('last_seen', { withTimezone: true }).notNull(),
  shortName: text('short_name'),
  displayName: text('display_name'),
  retiredAt: timestamp('retired_at', { withTimezone: true }),
})

export const machineNameClaim = pgTable.withRLS(
  'machine_name_claim',
  {
    id: identity(),
    spaceId: spaceIdentity(),
    shortName: text('short_name').notNull(),
    machineId: uuid('machine_id')
      .notNull()
      .references(() => machine.id),
    claimedAt: timestamp('claimed_at', { withTimezone: true }).notNull(),
  },
  (table) => {
    const [selectPolicy, insertPolicy] = tenantPolicies('machine_name_claim', table.spaceId)
    return [
      unique('machine_name_claim_space_short_name_unique').on(table.spaceId, table.shortName),
      selectPolicy!,
      insertPolicy!,
      pgPolicy('machine_name_claim_owner_delete', {
        for: 'delete',
        to: RECORD_OWNER_ROLE,
        using: sql`${table.spaceId} = nullif(current_setting('app.space_id', true), '')::uuid`,
      }),
    ]
  },
)

export const sshHost = pgTable.withRLS(
  'ssh_host',
  {
    id: identity(),
    spaceId: spaceIdentity(),
    name: text(),
    machineId: uuid('machine_id').references(() => machine.id),
    addresses: jsonb().notNull(),
    logins: jsonb().notNull(),
    sshPublicKey: text('ssh_public_key'),
    hostKey: text('host_key').notNull(),
    tunnelPublicKeys: jsonb('tunnel_public_keys').notNull(),
    wakeProvider: text('wake_provider'),
    signer: text().notNull(),
    signedAt: timestamp('signed_at', { withTimezone: true }).notNull(),
    signature: bytea().notNull(),
  },
  (table) => [
    unique('ssh_host_space_name_unique').on(table.spaceId, table.name),
    unique('ssh_host_machine_id_unique').on(table.machineId),
    check(
      'ssh_host_identity_check',
      sql`(${table.machineId} IS NOT NULL AND ${table.name} IS NULL) OR (${table.machineId} IS NULL AND ${table.name} IS NOT NULL)`,
    ),
    check(
      'ssh_host_machine_key_check',
      sql`(${table.machineId} IS NULL) = (${table.sshPublicKey} IS NULL)`,
    ),
    ...tenantPolicies('ssh_host', table.spaceId),
    pgPolicy('ssh_host_owner_delete', {
      for: 'delete',
      to: RECORD_OWNER_ROLE,
      using: sql`${table.spaceId} = nullif(current_setting('app.space_id', true), '')::uuid`,
    }),
  ],
)

export const project = pgTable.withRLS(
  'project',
  {
    id: identity(),
    spaceId: spaceIdentity(),
    name: text().notNull(),
    keyPrefixes: text('key_prefixes').array().notNull().default(sql`ARRAY[]::text[]`),
    checkoutPath: text('checkout_path'),
    stack: text(),
    canon: boolean().notNull().default(true),
    managedContext: boolean('managed_context').notNull().default(false),
    visibility: text(),
    repository: text(),
    landingBranch: text('landing_branch'),
    productionBranch: text('production_branch'),
    gate: text(),
    workerCheck: text('worker_check'),
    gateInput: text('gate_input'),
    gateTooling: jsonb('gate_tooling'),
    focusedTests: jsonb('focused_tests'),
    requireCleanMain: boolean('require_clean_main').notNull().default(true),
    color: text(),
    colorDark: text('color_dark'),
    envPrefix: text('env_prefix'),
    mcpServer: text('mcp_server'),
    workerMcpServers: text('worker_mcp_servers').array(),
    secretPaths: text('secret_paths').array(),
    mcpProbeTool: text('mcp_probe_tool'),
    mcpReaderTools: jsonb('mcp_reader_tools'),
    mcpWriterTools: jsonb('mcp_writer_tools'),
    mcpServers: jsonb('mcp_servers'),
    agentKeys: jsonb('agent_keys'),
    docs: jsonb(),
    reference: jsonb(),
    signals: jsonb(),
    review: jsonb(),
    testSubstance: jsonb('test_substance'),
    mechanicalChecks: jsonb('mechanical_checks'),
    release: jsonb(),
    states: jsonb(),
    tracker: jsonb(),
    worktree: jsonb(),
    steps: jsonb(),
    screenUsers: jsonb('screen_users'),
    revision: bigint({ mode: 'number' }).notNull().default(1),
    retiredAt: timestamp('retired_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    unique('project_space_name_unique').on(table.spaceId, table.name),
    unique('project_space_id_unique').on(table.spaceId, table.id),
    ...tenantPolicies('project', table.spaceId),
  ],
)

export const seq = pgTable.withRLS(
  'seq',
  {
    id: uuid('id').primaryKey(),
    spaceId: spaceIdentity(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => project.id),
    name: text().notNull(),
    next: bigint({ mode: 'bigint' }).notNull(),
  },
  (table) => [
    unique('seq_space_project_name_unique').on(table.spaceId, table.projectId, table.name),
    foreignKey({
      columns: [table.spaceId, table.projectId],
      foreignColumns: [project.spaceId, project.id],
      name: 'seq_space_project_fk',
    }).onUpdate('cascade'),
    ...tenantPolicies('seq', table.spaceId),
  ],
)
