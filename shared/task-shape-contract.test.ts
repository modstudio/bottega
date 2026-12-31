import { describe, expect, test } from 'bun:test'
import { changedDocumentWrite, taskDocumentViolations } from './task-document-shape.ts'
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
  const type = input.title ?? (input.create ? '' : undefined)
  return taskDocumentViolations({ ...input, type, tracker: true }).length === 0
}

/** Whether the platform writer accepts a body-only update of the stored document, in the tracker form. */
function acceptedUpdate(storedTitle: string, body: string | undefined): boolean {
  const write = changedDocumentWrite({ title: storedTitle, role: null, body: '' }, { body })
  return taskDocumentViolations({ ...write, tracker: true }).length === 0
}

const storedTitleOf = (example: TaskShapeExample): string | undefined =>
  example.kind === 'document' ? example.input.storedTitle : undefined

describe('task shape contract', () => {
  const text = taskShapeContractText()
  const contract = JSON.parse(text) as { examples: TaskShapeExample[] }

  test('every example passes or fails under the declared rules as marked', () => {
    const wrong = contract.examples
      .filter((example) => storedTitleOf(example) === undefined)
      .filter((example) => accepted(example) !== example.passes)
      .map((example) => `${example.kind}: ${example.about}`)
    expect(wrong).toEqual([])
    for (const kind of ['title', 'description', 'comment', 'document'])
      expect(
        new Set(contract.examples.filter((e) => e.kind === kind).map((e) => e.passes)).size,
      ).toBe(2)
  })

  test('the platform writer judges every stored-title example as marked', () => {
    const stored = contract.examples.flatMap((example) => {
      const title = storedTitleOf(example)
      return example.kind === 'document' && title !== undefined ? [{ example, title }] : []
    })
    const wrong = stored
      .filter(({ example, title }) => acceptedUpdate(title, example.input.body) !== example.passes)
      .map(({ example }) => example.about)
    expect(wrong).toEqual([])
    expect(new Set(stored.map(({ example }) => example.passes)).size).toBe(2)
  })
})
