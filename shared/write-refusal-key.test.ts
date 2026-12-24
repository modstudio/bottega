import { expect, test } from 'bun:test'
import { namesNoteRefusal, refusalCodeLine } from './write-refusal-key.ts'

test('each note write refusal is recognised by its code line, and nothing else', () => {
  for (const code of ['note.text-shape', 'note.secret-text', 'note.prose'])
    expect(namesNoteRefusal(`refused\n${refusalCodeLine(code)}`)).toBeTrue()
  expect(namesNoteRefusal(`refused\n${refusalCodeLine('task.comment.prose')}`)).toBeFalse()
  expect(namesNoteRefusal('the store is busy')).toBeFalse()
})
