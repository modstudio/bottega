import { expect, test } from 'bun:test'
import {
  type NOTE_CLASS_QUESTION,
  NOTE_CLASS_QUESTION_V3,
  NOTE_CLASS_QUESTION_V4,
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

test('note_class v4 changes only the ruled C1, C2 and C10 criteria', () => {
  expect(TYPED_QUESTION_DECLARATIONS).toContain(NOTE_CLASS_QUESTION_V4)
  expect(Object.keys(NOTE_CLASS_QUESTION_V4.criteria)).toEqual(
    Object.keys(NOTE_CLASS_QUESTION_V3.criteria),
  )
  expect(NOTE_CLASS_QUESTION_V4.criteria).toEqual({
    ...NOTE_CLASS_QUESTION_V3.criteria,
    C1: 'Unbounded calls: code calls a process, network service or lock with no deadline at all, so when the callee hangs, the caller waits indefinitely. A call that is only slow, a timeout that did fire, or a process that outlives its owner is not this class.',
    C2: 'Shared state changed and reported as success: a verb writes shared state (a record, file, branch or remote resource), partly or fully, and then reports success, or reports a failure that hides the write; the note shows both the write and the misleading report. A wrong exit code or message where nothing was written, a missing verb or writer, a refusal that changes nothing, or a step that assumes the wrong lifecycle state is not this class.',
    C10: "Lifecycle steps out of step: one workflow step or verb acts on a tree, run, cursor, merge or release state that another lifecycle step has already moved past, or never reaches, so following the lifecycle as written refuses, loops or stalls. A refusal whose cause or remedy is wrong (C13), a missing verb, a claim or resource that outlives its owner, or one verb's wrong output is not this class.",
  })
})
