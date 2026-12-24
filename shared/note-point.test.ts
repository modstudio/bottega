import { describe, expect, test } from 'bun:test'
import { noteLines, notePoint } from './note-point.ts'
import { noteShapeRule } from './write-shape.ts'

describe('note lines', () => {
  test.each(['\n', '\r\n', '\r', '\u2028', '\u2029'])(
    'the point and the shape break a note at %j',
    (end) => {
      const text = `point${end}${end}evidence`
      expect(noteLines(text)).toEqual(['point', '', 'evidence'])
      expect(notePoint(text)).toBe('point')
      expect(noteShapeRule(text)).toBeNull()
    },
  )
})
