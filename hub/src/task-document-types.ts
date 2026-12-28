import type { TaskDocumentRole } from './task-document-role.ts'

export type TaskDocumentSummary = {
  id: string
  number: number
  label: string
  task_key: string
  task_record_id: string
  role: TaskDocumentRole | null
  title: string
  updated_at: string
  body?: string
  version?: string
  created_at?: string
}

export type TaskDocument = TaskDocumentSummary & {
  body: string
  version: string
  created_at: string
}

/** A stored document as it is measured and backed up: its role is reported as stored, never refused. */
export type TaskDocumentRecord = {
  id: string
  project: string
  task_key: string
  task_record_id: string | null
  number: number | null
  role: string | null
  title: string
  body: string
  version: string
  created_at: string
  updated_at: string
}
