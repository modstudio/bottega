import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { taskDescriptionRule, taskTitleRule } from '../../../shared/task-shape.ts'
import { filedIssueDataLine, parseFiledIssue } from './issue-file.ts'
import {
  attachFiledReport,
  FILED_ISSUE_REPORT_TITLE,
  filedReportTaskDescription,
  filedReportTaskTitle,
  linkedFixTaskText,
  withFiledReport,
} from './issue-report-document.ts'

const report = filedIssueDataLine({
  version: 1,
  kind: 'defect',
  reporting_project: 'p',
  submitted_title: 'full title',
  what_happened: 'w'.repeat(5000),
  expected: 'e'.repeat(5000),
  reproduce_command: 'c',
  environment: 'env',
  evidence: 'ev',
  not_established: 'n',
})
const description = filedReportTaskDescription({
  kind: 'defect',
  what_happened: 'w'.repeat(5000),
  expected: 'e'.repeat(5000),
})

test('the filed task conforms and its report is read from the document', async () => {
  expect(taskDescriptionRule(description)).toBeNull()
  expect(taskTitleRule(filedReportTaskTitle('defect', 't'.repeat(300)).title)).toBeNull()
  const task = { key: 'DEV-1', title: 't', body: description }
  const shown = await withFiledReport({ task }, 'p', {
    documents: async () => [{ label: 'DEV-1/1', title: FILED_ISSUE_REPORT_TITLE }],
    document: async () => ({ body: report }),
  })
  expect(parseFiledIssue(shown).evidence).toBe('ev')
})

test('a marked issue without its document is not parsed, and an old issue reads its body', () => {
  expect(() => parseFiledIssue({ task: { key: 'DEV-1', body: description } })).toThrow(
    'task doc new DEV-1',
  )
  expect(parseFiledIssue({ task: { key: 'DEV-2', body: report } }).kind).toBe('defect')
})

test('a failed attach keeps the report and names the command', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'filed-report-test-'))
  try {
    const failed = attachFiledReport(
      'DEV-1',
      'p',
      report,
      async () => Promise.reject(new Error('down')),
      directory,
    )
    await expect(failed).rejects.toThrow('task doc new DEV-1 --project p')
    const [kept] = readdirSync(directory)
    expect(existsSync(join(directory, kept!, 'report.md'))).toBe(true)
    await attachFiledReport('DEV-1', 'p', report, async () => '', directory)
    expect(readdirSync(directory)).toEqual([kept!])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a report that cannot be saved is refused with the same command', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'filed-report-test-'))
  try {
    const occupied = join(directory, 'file')
    writeFileSync(occupied, '')
    await expect(attachFiledReport('DEV-1', 'p', report, async () => '', occupied)).rejects.toThrow(
      /DEV-1 was filed, but its report was not attached[\s\S]*could not be saved[\s\S]*task doc new DEV-1 --project p/,
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('the linked fix task conforms', () => {
  const linked = linkedFixTaskText({ key: 'DEV-1', title: 't'.repeat(100) }, 'c'.repeat(4000))
  expect(taskTitleRule(linked.title)).toBeNull()
  expect(taskDescriptionRule(linked.body)).toBeNull()
})
