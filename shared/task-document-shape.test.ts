import { expect, test } from 'bun:test'
import {
  groupTaskDocuments,
  refusedTaskDocument,
  TASK_DOCUMENT_RULES,
  TRACKER_DOCUMENT_TITLES,
  taskDocumentContract,
  taskDocumentRefusal,
  taskDocumentShapeLines,
  taskDocumentViolations,
} from './task-document-shape.ts'
import { FILED_ISSUE_REPORT_TITLE, LONG_MATERIAL_GUIDANCE } from './task-shape.ts'

const codes = (write: Parameters<typeof taskDocumentViolations>[0]) =>
  taskDocumentViolations(write).map((found) => found.code)

const CAPS = {
  requirements: 12_000,
  plan: 15_000,
  research: 12_000,
  acceptance: 10_000,
  sketch: 10_000,
}

test('a document has one of the types, judged only when the write sets one', () => {
  for (const type of [
    'requirements',
    'Plan',
    'RESEARCH',
    'DEV-1 Plan',
    'DEV-1 Acceptance',
    'sketch',
  ])
    expect(codes({ type })).toEqual([])
  for (const type of [null, '', 'Findings', 'decisions'])
    expect(codes({ type })).toEqual(['task.document-type'])
  expect(codes({})).toEqual([])
  expect(codes({ type: 'Plan', declaredType: 'requirements' })).toEqual(['task.document-type'])
  expect(codes({ type: 'Plan', declaredType: 'plan' })).toEqual([])
  expect(codes({ type: 'Research', declaredType: 'general' })).toEqual([])
})

test('decisions is a type only for a write into another tracker', () => {
  expect(codes({ type: 'DEV-1 Decisions', tracker: true })).toEqual([])
  expect(codes({ type: 'Decisions' })).toEqual(['task.document-type'])
  expect(codes({ type: 'decisions', role: 'decisions' })).toEqual(['task.document-type'])
  expect(TASK_DOCUMENT_RULES).not.toContain('Decisions (max')
})

test('a Report is never set by a write, and is left out of every offer and the untyped cap', () => {
  for (const tracker of [true, false])
    expect(codes({ type: 'DEV-1 Report', tracker })).toEqual(['task.document-type'])
  const body = (length: number) => 'x'.repeat(length)
  for (const [tracker, max] of [
    [true, 40_000],
    [false, 15_000],
  ] as const) {
    expect(codes({ title: 'Report', tracker, body: body(max) })).toEqual([])
    expect(codes({ title: 'Report', tracker, body: body(max + 1) })).toEqual([
      'task.document-shape',
    ])
  }
  expect(TRACKER_DOCUMENT_TITLES).not.toContain('Report')
  expect(taskDocumentShapeLines().join('\n')).not.toContain('Report')
  const { types, untypedMax } = taskDocumentContract()
  expect(types.find((type) => type.type === 'report')).toMatchObject({
    max: 40_000,
    filerOnly: true,
  })
  expect(untypedMax).toBe(15_000)
})

test('a body is capped by the type written, else the one the document already names', () => {
  const body = (length: number) => 'x'.repeat(length)
  for (const [type, max] of Object.entries(CAPS)) {
    expect(codes({ role: type, body: body(max) })).toEqual([])
    expect(codes({ role: type, body: body(max + 1) })).toEqual(['task.document-shape'])
  }
  expect(codes({ type: 'Decisions', tracker: true, body: body(10_001) })).toEqual([
    'task.document-shape',
  ])
  expect(codes({ role: 'plan', type: 'research', body: body(12_001) })).toEqual([
    'task.document-shape',
  ])
  expect(codes({ role: null, title: 'DEV-1 Sketch', body: body(10_001) })).toEqual([
    'task.document-shape',
  ])
  for (const tracker of [true, false]) {
    expect(codes({ tracker, body: body(15_000) })).toEqual([])
    expect(codes({ tracker, body: body(15_001) })).toEqual(['task.document-shape'])
  }
  const [found] = taskDocumentViolations({ role: 'plan', body: body(15_001) })
  expect(found!.rule).toBe('a plan document is at most 15000 characters (this one has 15001)')
})

test('a body holds no section another surface owns', () => {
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

test('only a Plan, or a tracker document that may be one, holds a Current state section', () => {
  const body = '## Current state\n\ntext'
  expect(codes({ role: 'plan', body })).toEqual([])
  expect(codes({ type: 'DEV-1 Plan', tracker: true, body })).toEqual([])
  expect(codes({ tracker: true, body })).toEqual([])
  expect(codes({ role: 'research', body })).toEqual(['task.document-shape'])
  expect(codes({ type: 'Sketch', tracker: true, body })).toEqual(['task.document-shape'])
  expect(codes({ role: 'plan', body: '## Progress' })).toEqual(['task.document-shape'])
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
  const body = `## Status\n\n${'x'.repeat(15_000)}`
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

test("a Current state section outside a Plan is refused as a Plan document's", () => {
  const [violation] = taskDocumentViolations({ body: '## Current state' })
  expect(violation!.rule).toContain('belongs to a Plan document')
})
