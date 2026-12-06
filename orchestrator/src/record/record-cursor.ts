// concern: record-cursor
/** Owns the opaque paging cursor shared by record API route families. */
import { z } from 'zod'
import {
  decodeRecordChangeCursor,
  encodeRecordChangeCursor,
} from '../../../shared/record/record-changes.ts'
import type { RulingPageCursor } from './record-question-contract.ts'

export type RecordCursor = { at: string; id: string }
export const recordCursorAt = Symbol('recordCursorAt')

export type RecordCursorRow = {
  id: string
  updatedAt: string
  [recordCursorAt]?: string
}

export type RecordListCursorRow = {
  id: string
  [recordCursorAt]: string
}

const RecordCursorSchema = z.object({
  at: z.string().datetime({ offset: true }),
  id: z.string().uuid(),
})

const taskFlowStageListCursorSchema = z.discriminatedUnion('order', [
  z.object({
    order: z.literal('project'),
    projectName: z.string().nullable(),
    number: z.number().int().positive(),
    id: z.string().uuid(),
  }),
  z.object({
    order: z.literal('newest'),
    number: z.number().int().positive(),
    id: z.string().uuid(),
  }),
])
export type TaskFlowStageListCursor = z.infer<typeof taskFlowStageListCursorSchema>

const snapshotListCursorSchema = z.object({ kind: z.string(), machineId: z.string().uuid() })
export type SnapshotListCursor = z.infer<typeof snapshotListCursorSchema>

const projectListCursorSchema = z.object({ spaceId: z.string().uuid(), name: z.string().min(1) })
export type ProjectListCursor = z.infer<typeof projectListCursorSchema>

const encodeTypedCursor = (cursor: unknown): string =>
  Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
const decodeTypedCursor = (value: string): unknown =>
  JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))

export const encodeSnapshotListCursor = (cursor: SnapshotListCursor): string =>
  encodeTypedCursor(cursor)
export const decodeSnapshotListCursor = (value: string): SnapshotListCursor =>
  snapshotListCursorSchema.parse(decodeTypedCursor(value))
export const encodeProjectListCursor = (cursor: ProjectListCursor): string =>
  encodeTypedCursor(cursor)
export const decodeProjectListCursor = (value: string): ProjectListCursor =>
  projectListCursorSchema.parse(decodeTypedCursor(value))

export const encodeRecordCursor = (cursor: RecordCursor): string => btoa(JSON.stringify(cursor))

export const decodeRecordCursor = (value: string): RecordCursor =>
  RecordCursorSchema.parse(JSON.parse(atob(value)))

export function encodeTaskFlowStageListCursor(cursor: TaskFlowStageListCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

export function decodeTaskFlowStageListCursor(value: string): TaskFlowStageListCursor {
  return taskFlowStageListCursorSchema.parse(
    JSON.parse(Buffer.from(value, 'base64url').toString('utf8')),
  )
}

export function encodeRulingPageCursor(cursor: RulingPageCursor): string {
  const page = `page:${String(cursor.questionNumber)}`
  return cursor.changeHead ? `${page}:${encodeRecordChangeCursor(cursor.changeHead)}` : page
}

export function parseRulingPageCursor(value: string): RulingPageCursor {
  const [number, encodedHead, ...extra] = value.slice(5).split(':')
  if (!value.startsWith('page:') || !number || extra.length > 0 || encodedHead === '')
    throw new Error('ruling page cursor is malformed')
  const questionNumber = Number(number)
  if (!Number.isSafeInteger(questionNumber)) throw new Error('ruling page cursor is malformed')
  return {
    questionNumber,
    ...(encodedHead ? { changeHead: decodeRecordChangeCursor(encodedHead) } : {}),
  }
}

export const recordCursorOf = (row: RecordCursorRow | RecordListCursorRow): RecordCursor => {
  const cursorAt = row[recordCursorAt]
  return {
    at: cursorAt === undefined ? (row as RecordCursorRow).updatedAt : cursorAt,
    id: row.id,
  }
}

export type StoredRecordCursorParse =
  | { cursor: RecordCursor; migrated: boolean }
  | { invalid: true }

const FIRST_RECORD_ID = '00000000-0000-0000-0000-000000000000'

export function parseStoredRecordCursor(
  value: string,
  acceptLegacyTimestamp: boolean,
): StoredRecordCursorParse {
  try {
    const parsed = RecordCursorSchema.safeParse(JSON.parse(value))
    if (parsed.success) return { cursor: parsed.data, migrated: false }
  } catch {
    // A legacy cursor is a raw timestamp rather than JSON.
  }
  if (acceptLegacyTimestamp) {
    const migrated = RecordCursorSchema.safeParse({ at: value, id: FIRST_RECORD_ID })
    if (migrated.success) return { cursor: migrated.data, migrated: true }
  }
  return { invalid: true }
}

export function pageRecordItems<T>(
  items: T[],
  limit: number,
  cursorOf: (item: T) => RecordCursor,
  returnEndCursor?: boolean,
): { items: T[]; nextCursor: string | null; endCursor?: string | null }
export function pageRecordItems<T, Cursor, EncodedCursor>(
  items: T[],
  limit: number,
  cursorOf: (item: T) => Cursor,
  returnEndCursor: boolean,
  encodeCursor: (cursor: Cursor) => EncodedCursor,
): { items: T[]; nextCursor: EncodedCursor | null; endCursor?: EncodedCursor | null }
export function pageRecordItems<T, Cursor>(
  items: T[],
  limit: number,
  cursorOf: (item: T) => Cursor,
  returnEndCursor = false,
  encodeCursor: (cursor: Cursor) => unknown = (cursor) =>
    encodeRecordCursor(cursor as RecordCursor),
) {
  const hasMore = items.length > limit
  if (hasMore) items.pop()
  const last = items.at(-1)
  const endCursor = last ? encodeCursor(cursorOf(last)) : null
  return {
    items,
    nextCursor: hasMore ? endCursor : null,
    ...(returnEndCursor ? { endCursor } : {}),
  }
}
