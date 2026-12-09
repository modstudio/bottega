// concern: postgres-tenant-binding
/** Binds database-enforced read and write tenancy for one transaction. */
import type { SQL } from 'bun'

export type TenantPrincipal = {
  userId: string
  spaceId: string
  spaceIds?: readonly string[]
}

export function tenantSpaceIds(principal: TenantPrincipal): readonly string[] {
  return principal.spaceIds ?? [principal.spaceId]
}

export async function bindTenant(tx: SQL, principal: TenantPrincipal): Promise<void> {
  await tx`SELECT set_config('app.user_id', ${principal.userId}, true)`
  await tx`SELECT set_config('app.space_id', ${principal.spaceId}, true)`
  await tx`SELECT set_config('app.space_ids', ${[...tenantSpaceIds(principal)].join(',')}, true)`
}
