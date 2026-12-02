#!/usr/bin/env bun
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import type { PublicCommandInvocation } from '../../shared/commander-public-path.ts'
import { program, run } from './cli-program.ts'
import { db, requireDatabase } from './db.ts'
import { hostedOutboxSummaryLines, listHostedOutbox, type OutboxEntry } from './outbox.ts'
import { loadOutboxChange } from './outbox-row.ts'

export async function main(argv: string[], invocation?: PublicCommandInvocation): Promise<number> {
  return run(program, argv, invocation)
}

/** Structured owner output for the product front door's composite outbox listing. */
export function outboxEntries(input: {
  limit: number
  after: string | null
}): Record<string, unknown>[] {
  requireDatabase()
  return listHostedOutbox(input.limit, input.after).map((entry) => {
    if (!entry.quarantine_reason?.startsWith('revisionless leftover')) return entry
    const change = loadOutboxChange(db(), entry)
    const row = change?.op === 'upsert' ? (change.row as Record<string, unknown>) : null
    const show =
      entry.table_name === 'hub_note'
        ? `${PLATFORM_SLUG} note show ${String(row?.number ?? entry.row_id)}`
        : `${PLATFORM_SLUG} task show ${String(row?.key ?? row?.task_key ?? entry.row_id)}`
    return {
      ...entry,
      remedy: `${show}; redo the edit, then ${PLATFORM_SLUG} record outbox discard hub:${entry.id}`,
    }
  })
}

/** Structured owner output for the product front door's composite storage report. */
export function tableStorageEntries() {
  requireDatabase()
  return Promise.all([import('./table-storage-report.ts'), import('./storage-lifecycle.ts')]).then(
    ([{ hubTableStorage }, { hubTableLifecycles }]) => ({
      ...hubTableStorage(),
      declarations: hubTableLifecycles,
    }),
  )
}

export function outboxSummaryLines(rows: readonly Record<string, unknown>[]): string[] {
  requireDatabase()
  return hostedOutboxSummaryLines(rows as OutboxEntry[])
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
