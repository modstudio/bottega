// concern: task shape judge
import { expect, test } from 'bun:test'
import { type TaskShapeExample, taskShapeContractText } from '../../shared/task-shape-contract.ts'
import { judgeTaskWrite, type TaskShapeJudgePorts } from './task-shape-judge.ts'

const ports: TaskShapeJudgePorts = {
  exemptTeams: () => [],
  pass: () => false,
  remedy: () => ({ kind: 'edit', text: 'fix it' }),
  count: () => {},
}

/** The tracker tool call an example stands for, or null where the hook cannot see its input. */
function call({ kind, input }: TaskShapeExample): [string, Record<string, unknown>] | null {
  if (kind === 'title') return ['task_update', { title: input.title }]
  if (kind === 'description')
    return input.hasRequirementsDocument
      ? null
      : ['task_create', { title: 'A title', description: input.body }]
  // The hook never reads the stored document, so it cannot see a stored title.
  if (kind !== 'document' || input.storedTitle !== undefined) return null
  const { title, body, declaredType, create } = input
  const tool = title === undefined && !create ? 'update-task-document-tool' : 'task_addDocument'
  const field = tool === 'task_addDocument' ? 'body' : 'content'
  return [tool, { title, type: declaredType, [field]: body }]
}

test('the hook that refuses tracker writes agrees with every exported example it can see', () => {
  const { examples } = JSON.parse(taskShapeContractText()) as { examples: TaskShapeExample[] }
  const judged = examples.flatMap((example) => {
    const sent = call(example)
    if (!sent) return []
    const payload = { tool_name: `mcp__tracker__${sent[0]}`, tool_input: sent[1] }
    return [{ example, status: judgeTaskWrite(JSON.parse(JSON.stringify(payload)), ports).status }]
  })
  const wrong = judged
    .filter(({ example, status }) => status !== (example.passes ? 'ok' : 'refused'))
    .map(({ example, status }) => `${example.kind}: ${example.about} (${status})`)
  expect(wrong).toEqual([])
  expect(new Set(judged.map(({ example }) => example.kind)).size).toBe(3)
})
