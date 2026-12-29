import { expect, test } from 'bun:test'
import { FILED_ISSUE_REPORT_TITLE } from '../../shared/task-shape.ts'
import {
  formatTaskDocumentShapeReport,
  measureTaskDocumentShape,
} from './task-document-shape-report.ts'
import type { TaskDocumentRecord } from './task-document-types.ts'

const document = (number: number, role: string | null, title: string): TaskDocumentRecord => ({
  id: `id-${number}`,
  project: 'app',
  task_key: 'DEV-1',
  task_record_id: 'task-1',
  number,
  role,
  title,
  body: '',
  version: 'v1',
  created_at: '',
  updated_at: '',
})

test('each document outside the document types takes one class and a reason', () => {
  const report = measureTaskDocumentShape([
    document(1, 'plan', 'attached-text: typed, so not listed'),
    document(2, null, 'attached-text:abc'),
    document(3, null, FILED_ISSUE_REPORT_TITLE),
    document(4, 'handoff', 'Handoff'),
    document(5, null, 'Notes'),
    document(6, 'handoff', 'attached-text:a role keeps it from being a step copy'),
  ])
  expect(report.documents).toBe(6)
  expect(report.outside.map((found) => [found.label, found.class])).toEqual([
    ['DEV-1/2', 'step copy'],
    ['DEV-1/3', 'filed issue report'],
    ['DEV-1/4', 'handoff'],
    ['DEV-1/5', 'untyped'],
    ['DEV-1/6', 'handoff'],
  ])
  expect(report.counts).toEqual({
    'step copy': 1,
    'filed issue report': 1,
    handoff: 2,
    untyped: 1,
  })
  const text = formatTaskDocumentShapeReport(report)
  expect(text).toContain('5 of 6 documents are outside the document types')
  expect(text).toContain('DEV-1/5  app  Notes')
  expect(report.outside.every((found) => found.reason.length > 0)).toBe(true)
})
