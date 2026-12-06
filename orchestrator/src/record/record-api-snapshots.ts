// concern: record API snapshot routes
/** Validates and renders tenant-bound snapshot reads and writes. */

import type { Context, Hono } from 'hono'
import { z } from 'zod'
import type { RecordWriteTelemetryEnvironment } from './record-api-write-telemetry.ts'
import type { ConfigTenant } from './record-config.ts'
import {
  decodeSnapshotListCursor,
  encodeSnapshotListCursor,
  type SnapshotListCursor,
} from './record-cursor.ts'
import {
  RECORD_SNAPSHOTS_PAGE_LIMIT,
  type RecordSnapshot,
  SNAPSHOT_KINDS,
  type SnapshotKind,
} from './record-snapshots.ts'

export const SNAPSHOT_MAX_BYTES = 1024 * 1024

type Tenant = Omit<ConfigTenant, 'spaceIds'> & { spaceIds: string[]; uuidKeyedRead?: true }

export type RecordSnapshotRouteDeps = {
  upsertSnapshot(
    input: Tenant & { kind: SnapshotKind; machineId: string; payload: unknown },
  ): Promise<{ takenAt: string }>
  listSnapshots(
    input: Tenant & { limit: number; after: SnapshotListCursor | null },
  ): Promise<RecordSnapshot[]>
}

type Ports = {
  scope(context: Context<RecordWriteTelemetryEnvironment>): Tenant | null
  noSpace(context: Context<RecordWriteTelemetryEnvironment>): Response
}

export function registerRecordSnapshotRoutes(
  app: Hono<RecordWriteTelemetryEnvironment>,
  deps: RecordSnapshotRouteDeps,
  ports: Ports,
): void {
  app.put('/v1/snapshots/:kind', async (context) => {
    const tenant = ports.scope(context)
    if (!tenant) return ports.noSpace(context)
    const kind = z.enum(SNAPSHOT_KINDS).safeParse(context.req.param('kind'))
    if (!kind.success) return context.json({ error: 'invalid snapshot kind' }, 400)
    const body = z
      .object({ machineId: z.string().uuid(), payload: z.json() })
      .safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json({ error: 'invalid snapshot' }, 400)
    const bytes = new TextEncoder().encode(JSON.stringify(body.data.payload)).byteLength
    if (bytes > SNAPSHOT_MAX_BYTES)
      return context.json({ error: `snapshot payload exceeds ${SNAPSHOT_MAX_BYTES} bytes` }, 413)
    return context.json(await deps.upsertSnapshot({ ...tenant, kind: kind.data, ...body.data }))
  })

  app.get('/v1/snapshots', async (context) => {
    const tenant = ports.scope(context)
    if (!tenant) return ports.noSpace(context)
    const parsed = z
      .object({
        limit: z.coerce.number().int().min(1).max(RECORD_SNAPSHOTS_PAGE_LIMIT).optional(),
        after: z.string().optional(),
      })
      .safeParse(context.req.query())
    if (!parsed.success)
      return context.json(
        {
          error: `snapshot limit must be between 1 and ${RECORD_SNAPSHOTS_PAGE_LIMIT}; send a smaller limit`,
        },
        400,
      )
    let after: SnapshotListCursor | null = null
    try {
      after = parsed.data.after ? decodeSnapshotListCursor(parsed.data.after) : null
    } catch {
      return context.json({ error: 'snapshot after cursor is invalid; restart without after' }, 400)
    }
    const limit = parsed.data.limit ?? RECORD_SNAPSHOTS_PAGE_LIMIT
    const items = await deps.listSnapshots({ ...tenant, limit, after })
    const hasMore = items.length > limit
    if (hasMore) items.pop()
    const last = items.at(-1)
    const nextCursor =
      hasMore && last
        ? encodeSnapshotListCursor({ kind: last.kind, machineId: last.machineId })
        : null
    if (parsed.data.limit === undefined && parsed.data.after === undefined && nextCursor)
      return context.json(
        { error: 'snapshot list exceeds the legacy response; upgrade the client to use paging' },
        409,
      )
    return context.json({ items, nextCursor })
  })
}
