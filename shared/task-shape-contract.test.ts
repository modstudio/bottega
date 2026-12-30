import { describe, expect, test } from 'bun:test'
import { taskDocumentViolations } from './task-document-shape.ts'
import {
  isProseMirrorDocument,
  requirementsPlaceRule,
  taskDescriptionRule,
  taskTitleRule,
} from './task-shape.ts'
import { type TaskShapeExample, taskShapeContractText } from './task-shape-contract.ts'
import { taskCommentRule } from './write-shape.ts'

/** Whether Bottega's own rules accept the example, judged as a write into a tracker. */
function accepted({ kind, input }: TaskShapeExample): boolean {
  if (kind === 'title') return taskTitleRule(input.title) === null
  if (kind === 'comment') return taskCommentRule(input.body) === null
  if (input.body && isProseMirrorDocument(input.body)) return false
  if (kind === 'description')
    return (
      taskDescriptionRule(input.body) === null &&
      requirementsPlaceRule(input.body, input.hasRequirementsDocument ?? false) === null
    )
  return taskDocumentViolations({ ...input, type: input.title, tracker: true }).length === 0
}

describe('task shape contract', () => {
  const text = taskShapeContractText()
  const contract = JSON.parse(text) as { examples: TaskShapeExample[] }

  test("every example passes or fails under Bottega's rules as marked", () => {
    const wrong = contract.examples
      .filter((example) => accepted(example) !== example.passes)
      .map((example) => `${example.kind}: ${example.about}`)
    expect(wrong).toEqual([])
    for (const kind of ['title', 'description', 'comment', 'document'])
      expect(
        new Set(contract.examples.filter((e) => e.kind === kind).map((e) => e.passes)).size,
      ).toBe(2)
  })

  test('the text is deterministic and ends with a newline', () => {
    expect(taskShapeContractText()).toBe(text)
    expect(text.endsWith('}\n')).toBe(true)
  })
})
