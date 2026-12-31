import { expect, test } from 'bun:test'
import { architectureRules } from './architecture.ts'

test.each([
  'orchestrator/src/record/record-task-flow-write-client.ts',
  'orchestrator/src/workflow/task-flow-local-write.ts',
])('only the save module may import %s in production', (target) => {
  const rules = architectureRules().forbidden
  const guard = rules.find((rule) => rule.name === 'task-flow-writes-enter-through-save')
  expect(guard).toBeDefined()
  expect(target).toMatch(new RegExp(guard!.to.path!))
  const exceptions = new RegExp((guard!.from.pathNot as string[]).join('|'))
  expect('orchestrator/src/workflow/workflow-cursor-compose.ts').not.toMatch(exceptions)
  expect('orchestrator/src/workflow/task-flow-save.ts').toMatch(exceptions)
  expect('orchestrator/src/workflow/task-flow-save.test.ts').toMatch(exceptions)
  expect('orchestrator/src/workflow/flow-cursor-contract.fixture.ts').toMatch(exceptions)
})
