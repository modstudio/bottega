// concern: local lifecycle transaction support
/** Wraps local writes and produces the same errors as the record API client. */
import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LifecycleChangeRecord } from '../../../shared/lifecycle-contract.ts'
import { writeTransaction } from '../database/db.ts'
import { recordApiError } from './record-api-client-error.ts'
import { changeRow } from './record-lifecycle-rows.ts'

export function localLifecycleRefusal(
  error: string,
  remedy?: string,
  code?: string,
  status = 409,
): never {
  throw recordApiError({ error, remedy, code }, status)
}

export const showLocalLifecycleChange = (selector: string) =>
  `${PLATFORM_SLUG} change show ${selector}`

export function localLifecycleFenced(change: LifecycleChangeRecord | null): never {
  return localLifecycleRefusal(
    'lifecycle write lost its lease or requested a disallowed transition',
    showLocalLifecycleChange(change?.taskKey ?? change?.id ?? '<task-key>'),
    'lifecycle_write_fenced',
  )
}

export function localLifecycleChange(database: Database, id: string) {
  const row = database.query('SELECT * FROM lifecycle_change WHERE id=?').get(id)
  return row ? changeRow(row as Record<string, unknown>) : null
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
