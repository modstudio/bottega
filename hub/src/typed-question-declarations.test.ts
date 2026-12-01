import { expect, test } from 'bun:test'
import {
  type NOTE_CLASS_QUESTION,
  NOTE_CLASS_QUESTION_V3,
  TYPED_QUESTION_DECLARATIONS,
} from './typed-question-declarations.ts'

test('note_class v3 declares its ruled codes and retains the ruled v1 criteria verbatim', () => {
  const v1 = TYPED_QUESTION_DECLARATIONS.find(
    (question): question is typeof NOTE_CLASS_QUESTION =>
      question.id === 'note_class' && question.type === 'choice' && question.version === 1,
  )!
  expect(Object.keys(NOTE_CLASS_QUESTION_V3.criteria)).toEqual([
    'C1',
    'C2',
    'C4',
    'C5',
    'C6',
    'C7',
    'C10',
    'C11',
    'C12',
    'C13',
    'none',
  ])
  for (const code of ['C1', 'C4', 'C5', 'C6', 'C7', 'none'])
    expect(NOTE_CLASS_QUESTION_V3.criteria[code]).toBe(v1.criteria[code])
})
