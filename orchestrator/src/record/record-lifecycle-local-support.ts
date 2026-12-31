// concern: local lifecycle transaction support
/** Wraps local writes and produces the same errors as the record API client. */
import type { Database } from 'bun:sqlite'
import type { z } from 'zod'
import { writeTransaction } from '../database/db.ts'
import { recordApiError } from './record-api-client-error.ts'
import { lifecycleInput } from './record-lifecycle-input.ts'
import type { LifecycleRefusal } from './record-lifecycle-refusal.ts'
import { changeRow, flowChangeRow } from './record-lifecycle-rows.ts'

export function localLifecycleRefusal([body, status]: LifecycleRefusal): never {
  throw recordApiError(body, status)
}

export function parseLifecycleInput<Output>(
  schema: z.ZodType<Output>,
  input: unknown,
  refusal: LifecycleRefusal,
): Output {
  const result = schema.safeParse(input)
  return result.success ? result.data : localLifecycleRefusal(refusal)
}

export function localLifecycleId(value: string, refusal: LifecycleRefusal): string {
  return parseLifecycleInput(lifecycleInput.id, value, refusal).toLowerCase()
}

function localChangeRow(database: Database, id: string) {
  return database
    .query<Record<string, unknown>, [string]>('SELECT * FROM lifecycle_change WHERE id=?')
    .get(id)
}

export function localLifecycleChange(database: Database, id: string) {
  const row = localChangeRow(database, id)
  return row ? changeRow(row) : null
}

export function localLifecycleFlowChange(database: Database, id: string) {
  const row = localChangeRow(database, id)
  return row ? flowChangeRow(row, true) : null
}

export function writeLocalLifecycle<T extends object>(
  database: Database,
  operation: (now: string) => T,
): T {
  return writeTransaction(
    () => operation(new Date().toISOString()) as T & { then?: never },
    database,
  )
}
