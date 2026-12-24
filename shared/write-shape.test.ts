import { describe, expect, test } from 'bun:test'
import { notePoint } from './note-point.ts'
import { secretShapedRule } from './secret-shaped.ts'
import {
  conformingNoteText,
  conformingTaskComment,
  NOTE_EVIDENCE_MAX,
  NOTE_POINT_MAX,
  noteShapeRule,
  TASK_COMMENT_MAX,
  taskCommentRule,
} from './write-shape.ts'

describe('note shape', () => {
  test('a point and evidence after one blank line conform at both limits', () => {
    const text = `${'p'.repeat(NOTE_POINT_MAX)}\n\n${'e'.repeat(NOTE_EVIDENCE_MAX)}`
    expect(noteShapeRule(text)).toBeNull()
  })

  test.each([
    ['p'.repeat(NOTE_POINT_MAX + 1), 'at most 200'],
    [`point\n\n${'e'.repeat(NOTE_EVIDENCE_MAX + 1)}`, 'at most 1000'],
    ['point\nevidence', 'exactly one blank line'],
    ['point\n\n\nevidence', 'exactly one blank line'],
  ])('refuses %#', (text, rule) => {
    expect(noteShapeRule(text)).toContain(rule)
  })

  test('generated text is cut to the shape with its quotation closed', () => {
    const made = conformingNoteText({ point: 'word '.repeat(80), quoted: 'q '.repeat(2000) })
    expect(noteShapeRule(made)).toBeNull()
    expect(made.endsWith('\n```')).toBeTrue()
    expect(notePoint(made).length).toBeLessThanOrEqual(NOTE_POINT_MAX)
  })

  test('a generated commit hash is abbreviated rather than refused', () => {
    const made = conformingNoteText({ point: `landed ${'a1'.repeat(20)}` })
    expect(made).toStartWith('landed a1')
    expect(secretShapedRule(made)).toBeNull()
  })
})

describe('task comment shape', () => {
  test('refuses over the limit and cuts generated comments to it', () => {
    expect(taskCommentRule('x'.repeat(TASK_COMMENT_MAX))).toBeNull()
    expect(taskCommentRule('x'.repeat(TASK_COMMENT_MAX + 1))).toContain('at most 1000')
    expect(taskCommentRule(conformingTaskComment('lead', 'q'.repeat(5000)))).toBeNull()
  })
})
