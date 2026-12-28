import { expect, test } from 'bun:test'
import {
  groupTaskDocuments,
  refusedTaskDocument,
  TASK_DOCUMENT_MAX,
  taskDocumentRefusal,
  taskDocumentViolations,
} from './task-document-shape.ts'
import { FILED_ISSUE_REPORT_TITLE, LONG_MATERIAL_GUIDANCE } from './task-shape.ts'

const codes = (write: Parameters<typeof taskDocumentViolations>[0]) =>
  taskDocumentViolations(write).map((found) => found.code)

test('a document has one of four types, judged only when the write sets one', () => {
  for (const type of ['requirements', 'Plan', 'RESEARCH', 'DEV-1 Plan', 'DEV-1 Acceptance'])
    expect(codes({ type })).toEqual([])
  for (const type of [null, '', 'Findings', 'decisions'])
    expect(codes({ type })).toEqual(['task.document-type'])
  expect(codes({})).toEqual([])
  expect(codes({ type: 'Plan', declaredType: 'requirements' })).toEqual(['task.document-type'])
  expect(codes({ type: 'Plan', declaredType: 'plan' })).toEqual([])
  expect(codes({ type: 'Research', declaredType: 'general' })).toEqual([])
})

test('a body is bounded and holds no section another surface owns', () => {
  expect(codes({ body: 'x'.repeat(TASK_DOCUMENT_MAX) })).toEqual([])
  expect(codes({ body: 'x'.repeat(TASK_DOCUMENT_MAX + 1) })).toEqual(['task.document-shape'])
  for (const name of [
    'objective',
    'Acceptance Criteria',
    'Out of scope',
    'Status',
    'Current state',
    'Progress',
    'Next steps',
    'Decisions',
    'HANDOFF',
    'Status / where we are',
  ]) {
    expect(codes({ body: `## ${name}\n\ntext` })).toEqual(['task.document-shape'])
    expect(codes({ body: `### ${name}\n\n\`\`\`\n## ${name}\n\`\`\`` })).toEqual([])
  }
})

test('the status section is refused as the task description’s', () => {
  const [found] = taskDocumentViolations({ body: '## Status / where we are' })
  expect(found!.rule).toContain('belongs to the task description')
})

test('a typed document is titled by its type when the write names title or role', () => {
  for (const title of ['Requirements', 'Plan', 'Research', 'Acceptance'])
    expect(codes({ role: title.toLowerCase(), titled: true, title })).toEqual([])
  for (const title of ['DEV-1 Plan', 'plan', 'Findings', FILED_ISSUE_REPORT_TITLE])
    expect(codes({ role: 'plan', titled: true, title })).toEqual(['task.document-type'])
  expect(codes({ role: 'plan', title: 'DEV-1 Plan', body: 'revised' })).toEqual([])
  expect(codes({ role: 'handoff', titled: true, title: 'Notes' })).toEqual([])
  expect(codes({ role: null, titled: true, title: 'Notes' })).toEqual([])
})

test('handoff and filed issue report documents are not judged', () => {
  const body = `## Status\n\n${'x'.repeat(TASK_DOCUMENT_MAX)}`
  expect(codes({ role: 'handoff', type: 'handoff', body })).toEqual([])
  expect(codes({ title: FILED_ISSUE_REPORT_TITLE, type: null, body })).toEqual([])
  expect(codes({ title: 'DEV-1 Acceptance', type: null, body })).toEqual([
    'task.document-type',
    'task.document-shape',
  ])
})

test('a refusal names where long material goes, and a passed code is not refused', () => {
  const [refused] = refusedTaskDocument({ type: null, body: '## Status' }, (code) =>
    code.endsWith('shape'),
  )
  expect(refused!.violation.code).toBe('task.document-type')
  const text = taskDocumentRefusal(refused!.violation, 'fix it', {
    remedy: (code) => ({ kind: 'edit', text: `override ${code}` }),
  })
  expect(text).toContain(LONG_MATERIAL_GUIDANCE)
  expect(text).toContain('override task.document-type')
  const passed = refusedTaskDocument({ body: '## Status' }, (code) => code.endsWith('shape'))
  expect([...passed]).toEqual([])
})

test('typed documents lead in type order and every other one is older', () => {
  const documents = [
    { role: null, id: 'note' },
    { role: 'acceptance', id: 'a' },
    { role: 'handoff', id: 'h' },
    { role: 'requirements', id: 'r' },
  ]
  const { typed, older } = groupTaskDocuments(documents)
  expect(typed.map((document) => document.id)).toEqual(['r', 'a'])
  expect(older.map((document) => document.id)).toEqual(['note', 'h'])
})
