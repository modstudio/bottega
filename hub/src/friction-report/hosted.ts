import type { SQL } from 'bun'
import { type TaskIdentity, withHostedTenant } from '../hosted-tenant.ts'
import { frictionQueries, MAX_GROUPS } from './queries.ts'
import type { FrictionCount, FrictionMachine, FrictionRequest, FrictionSpace } from './report.ts'

function requireComplete<T>(rows: T[]): T[] {
  if (rows.length > MAX_GROUPS)
    throw new Error(
      'Friction report reached the grouped row cap. Retry with --project or fewer weeks.',
    )
  return rows
}

async function latestMachineRuns(tx: SQL, spaceId: string, counts: FrictionCount[], at: string) {
  const observed = [
    ...new Set(counts.flatMap((row) => (row.scope === 'machine' && row.label ? [row.label] : []))),
  ]
  const rows: FrictionMachine[] = await tx`
    WITH latest AS (
      SELECT machine_id, MAX(started_at) AS latest_run
      FROM run WHERE space_id = ${spaceId}::uuid AND NOT probe AND started_at < ${at}::timestamptz
      GROUP BY machine_id
    )
    SELECT m.id::text AS id, COALESCE(m.display_name, m.name) AS name,
      to_char(latest.latest_run AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS latest_run
    FROM machine m LEFT JOIN latest ON latest.machine_id = m.id
    WHERE latest.machine_id IS NOT NULL OR m.id::text = ANY(${tx.array(observed, 'text')})
    LIMIT ${MAX_GROUPS + 1}`
  return requireComplete(rows)
}

export async function hostedFriction(
  db: SQL,
  identity: TaskIdentity,
  input: FrictionRequest,
): Promise<FrictionSpace> {
  return withHostedTenant(db, identity, async (tx) => {
    await tx`SET LOCAL statement_timeout = '5s'`
    const queries = frictionQueries(tx, identity.spaceId, input)
    const counts = (await Promise.all(queries)).flatMap(requireComplete)
    const machines = await latestMachineRuns(tx, identity.spaceId, counts, input.at)
    return { counts, machines }
  })
}
