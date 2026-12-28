import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exportTaskDocuments } from './task-document-export.ts'
import type { TaskDocumentRecord } from './task-document-types.ts'

const document: TaskDocumentRecord = {
  id: '01990000-0000-7000-8000-000000000001',
  project: 'app',
  task_key: 'DEV-1',
  task_record_id: 'task-1',
  number: 2,
  role: 'plan',
  title: 'Plan',
  body: 'Unicode body: שלום\n',
  version: 'v1',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
}

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'task-document-export-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

test('an exported file recovers its document and proves its body by hash', async () => {
  const directory = join(root, 'new')
  expect(await exportTaskDocuments(directory, async () => [document])).toBe(1)
  const [file] = readdirSync(directory)
  const { body_sha256, ...recovered } = JSON.parse(readFileSync(join(directory, file!), 'utf8'))
  expect(recovered).toEqual(document)
  expect(body_sha256).toBe(createHash('sha256').update(document.body).digest('hex'))
})

test('a directory that is not empty is refused before anything is read or written', async () => {
  writeFileSync(join(root, 'kept'), 'kept')
  let reads = 0
  await expect(
    exportTaskDocuments(root, async () => {
      reads++
      return [document]
    }),
  ).rejects.toThrow('with an empty or new directory')
  expect(reads).toBe(0)
  expect(readdirSync(root)).toEqual(['kept'])
})
