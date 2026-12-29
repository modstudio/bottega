// concern: record-api-config-value-routes
/** Validates the bounded hosted config_value HTTP surface. */

import type { Context, Hono } from 'hono'
import { z } from 'zod'
import {
  CONFIG_PLAIN_TYPES,
  CONFIG_SECRET_TYPES,
  configVariable,
  parseConfigPath,
} from '../../../shared/config-store.ts'
import { CREDENTIAL_ENVIRONMENTS, CREDENTIAL_MODES } from '../../../shared/credential.ts'
import { CONFIG_VALUES_PAGE_LIMIT } from '../../../shared/record-paging-contract.ts'
import type { RecordConfigRouteDeps } from './record-api-config-contract.ts'
import type { RecordIdentity } from './record-auth.ts'
import { CONFIG_SCOPES, type ConfigTenant } from './record-config.ts'
import { pageRecordItems } from './record-cursor.ts'

type Environment = { Variables: { identity: RecordIdentity; destinationSpaceId?: string } }
type Tenant = Omit<ConfigTenant, 'spaceIds'> & { spaceIds: string[] }
type Helpers = {
  scope(context: Context<Environment>): Tenant | null
  noSpace(context: Context<Environment>): Response
  writeError(context: Context<Environment>, error: unknown): Response
}

const path = z.string().refine((value) => {
  try {
    parseConfigPath(value)
    return true
  } catch {
    return false
  }
})
const optionalProject = z.preprocess(
  (value) => (value === '' ? null : value),
  z.string().uuid().nullable().optional(),
)
const address = z.object({
  path,
  scope: z.enum(CONFIG_SCOPES),
  projectId: optionalProject,
  mode: z.enum(CREDENTIAL_MODES).default('default'),
  environment: z.enum(CREDENTIAL_ENVIRONMENTS).default('local'),
})
const writeCommon = address.extend({
  variable: z.string(),
  reachSpaceIds: z.array(z.string().uuid()).nullable().optional(),
  expectedRowVersion: z.number().int().positive().nullable(),
  expectedRowId: z.string().uuid().optional(),
})
const write = z.discriminatedUnion('type', [
  writeCommon.extend({
    type: z.enum(CONFIG_PLAIN_TYPES),
    plainValue: z.string(),
    envelope: z.never().optional(),
    dekId: z.never().optional(),
    hint: z.never().optional(),
  }),
  writeCommon.extend({
    type: z.enum(CONFIG_SECRET_TYPES),
    plainValue: z.never().optional(),
    envelope: z.string().base64url(),
    dekId: z.string().uuid(),
    hint: z.string().min(1),
  }),
])

export function registerRecordConfigValueRoutes(
  app: Hono<Environment>,
  deps: Pick<
    RecordConfigRouteDeps,
    'listConfigValues' | 'getConfigValue' | 'putConfigValue' | 'deleteConfigValue'
  >,
  helpers: Helpers,
): void {
  app.get('/v1/config/values', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const query = z
      .object({
        projectId: optionalProject,
        path: path.optional(),
        mode: z.enum(CREDENTIAL_MODES).optional(),
        environment: z.enum(CREDENTIAL_ENVIRONMENTS).optional(),
        limit: z.coerce.number().int().min(1).max(CONFIG_VALUES_PAGE_LIMIT),
        after: z.string().uuid().optional(),
      })
      .safeParse(context.req.query())
    if (!query.success) return context.json({ error: 'invalid config value list query' }, 400)
    const items = await deps.listConfigValues({
      ...tenant,
      ...query.data,
      after: query.data.after ?? null,
    })
    return context.json(
      pageRecordItems(
        items,
        query.data.limit,
        (item) => item.id,
        false,
        (id) => id,
      ),
    )
  })
  app.get('/v1/config/value', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const query = address.safeParse(context.req.query())
    if (!query.success) return context.json({ error: 'invalid config value address' }, 422)
    const item = await deps.getConfigValue({ ...tenant, ...query.data })
    if (!item) return context.json({ error: 'config value not found' }, 404)
    return context.json({
      ...item,
      envelope: item.envelope ? Buffer.from(item.envelope).toString('base64url') : undefined,
    })
  })
  app.put('/v1/config/value', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const body = write.safeParse(await context.req.json().catch(() => null))
    if (!body.success || body.data.variable !== configVariable(body.data.path))
      return context.json({ error: 'invalid config value body' }, 422)
    try {
      const { envelope: encodedEnvelope, ...value } = body.data
      const envelope =
        encodedEnvelope === undefined
          ? undefined
          : encodedEnvelope === null
            ? null
            : new Uint8Array(Buffer.from(encodedEnvelope, 'base64url'))
      const item = await deps.putConfigValue({
        ...tenant,
        ...value,
        envelope,
      })
      return context.json({ ...item, envelope: undefined })
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
  app.delete('/v1/config/value', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const body = address
      .extend({ expectedRowVersion: z.number().int().positive() })
      .safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json({ error: 'invalid config value delete body' }, 422)
    try {
      await deps.deleteConfigValue({ ...tenant, ...body.data })
      return context.json({ deleted: true })
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
}
