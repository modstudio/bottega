// concern: record-space-agents
/** Owns tenant-bound hosted space-agent declaration reads and mutations. */
import type { SQL } from 'bun'
import { maskHostedTableWrite } from '../../../shared/hosted-secret-mask.ts'
import { bindTenant, type TenantPrincipal } from '../../../shared/record/tenant.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { recordPool } from './record-pool.ts'

type Tenant = { url: string } & TenantPrincipal
export type RecordSpaceAgent = {
  name: string
  harness: string
  backend: string | null
  model: string
  baseUrl: string | null
  transport: string
  provider: string | null
  apiKeySecret: string | null
  requestSettings: unknown | null
  jobs: unknown | null
  preferredJobs: unknown | null
  maxConcurrent: number | null
  contextTokens: number | null
  routeMetered: boolean
  trainsOnInputs: boolean
  secondOnly: boolean
  operatedBy: string
  billing: string
  enabled: boolean
  disabledReason: string | null
}

export type RecordSpaceAgentWrite = Omit<
  RecordSpaceAgent,
  'contextTokens' | 'enabled' | 'disabledReason' | 'secondOnly'
> & {
  contextTokens?: number | null
  secondOnly?: boolean
  enabled?: boolean
  disabledReason?: string | null
}

async function tenant<T>(input: Tenant, use: (tx: SQL) => Promise<T>): Promise<T> {
  return recordPool(input.url).begin(async (tx) => {
    await bindTenant(tx, input)
    return use(tx)
  })
}

function output(row: Record<string, unknown>): RecordSpaceAgent {
  return {
    name: String(row.name),
    harness: String(row.harness),
    backend: row.backend === null ? null : String(row.backend),
    model: String(row.model),
    baseUrl: row.base_url === null ? null : String(row.base_url),
    transport: String(row.transport),
    provider: row.provider === null ? null : String(row.provider),
    apiKeySecret: row.api_key_secret === null ? null : String(row.api_key_secret),
    requestSettings: row.request_settings,
    jobs: row.jobs,
    preferredJobs: row.preferred_jobs,
    maxConcurrent: row.max_concurrent === null ? null : Number(row.max_concurrent),
    contextTokens: row.context_tokens === null ? null : Number(row.context_tokens),
    routeMetered: Boolean(row.route_metered),
    trainsOnInputs: Boolean(row.trains_on_inputs),
    secondOnly: Boolean(row.second_only),
    operatedBy: String(row.operated_by),
    billing: String(row.billing),
    enabled: Boolean(row.enabled),
    disabledReason: row.disabled_reason === null ? null : String(row.disabled_reason),
  }
}

export async function readRecordSpaceAgents(input: Tenant): Promise<RecordSpaceAgent[]> {
  return tenant(input, async (tx) => {
    const rows = (await tx`
      SELECT * FROM space_agent WHERE space_id=${input.spaceId}::uuid ORDER BY name
    `) as Record<string, unknown>[]
    return rows.map(output)
  })
}

export async function upsertRecordSpaceAgent(
  original: Tenant & RecordSpaceAgentWrite,
): Promise<RecordSpaceAgent> {
  const input = maskHostedTableWrite('space_agent', original)
  const contextTokensStated = input.contextTokens !== undefined
  const secondOnlyStated = input.secondOnly !== undefined
  const enablementStated = input.enabled !== undefined
  const enabled = input.enabled ?? true
  const disabledReason = enablementStated ? (input.disabledReason ?? null) : null
  return tenant(input, async (tx) => {
    const rows = (await tx`
      INSERT INTO space_agent(
        id,space_id,name,harness,backend,model,base_url,transport,provider,api_key_secret,
        request_settings,jobs,preferred_jobs,max_concurrent,context_tokens,route_metered,trains_on_inputs,
        operated_by,billing,enabled,disabled_reason,second_only
      ) VALUES (
        ${newRecordId()}::uuid,${input.spaceId}::uuid,${input.name},${input.harness},
        ${input.backend},${input.model},${input.baseUrl},${input.transport},${input.provider},
        ${input.apiKeySecret},${input.requestSettings},${input.jobs},${input.preferredJobs},
        ${input.maxConcurrent},${input.contextTokens ?? null},${input.routeMetered},${input.trainsOnInputs},${input.operatedBy},
        ${input.billing},${enabled},${disabledReason},${input.secondOnly ?? false}
      ) ON CONFLICT (space_id,name) DO UPDATE SET
        harness=excluded.harness,backend=excluded.backend,model=excluded.model,
        base_url=excluded.base_url,transport=excluded.transport,provider=excluded.provider,
        api_key_secret=excluded.api_key_secret,request_settings=excluded.request_settings,
        jobs=excluded.jobs,preferred_jobs=excluded.preferred_jobs,
        max_concurrent=excluded.max_concurrent,
        context_tokens=CASE WHEN ${contextTokensStated}
          THEN excluded.context_tokens ELSE space_agent.context_tokens END,
        route_metered=excluded.route_metered,
        trains_on_inputs=excluded.trains_on_inputs,operated_by=excluded.operated_by,
        billing=excluded.billing,
        second_only=CASE WHEN ${secondOnlyStated}
          THEN excluded.second_only ELSE space_agent.second_only END,
        enabled=CASE WHEN ${enablementStated} THEN excluded.enabled ELSE space_agent.enabled END,
        disabled_reason=CASE WHEN ${enablementStated}
          THEN excluded.disabled_reason ELSE space_agent.disabled_reason END
      RETURNING *
    `) as Record<string, unknown>[]
    return output(rows[0]!)
  })
}

export async function deleteRecordSpaceAgent(
  input: Tenant & { name: string },
): Promise<{ removed: boolean }> {
  return tenant(input, async (tx) => {
    const rows = (await tx`
      DELETE FROM space_agent WHERE space_id=${input.spaceId}::uuid AND name=${input.name}
      RETURNING id
    `) as Record<string, unknown>[]
    return { removed: rows.length === 1 }
  })
}
