import { expect, test } from 'bun:test'
import { database } from './workflow-cursor-test.fixture.ts'
import { validateWorkflowDefinition } from './workflows.ts'
import { validWorkflow } from './workflows-test.fixture.ts'

test('workflow import refuses an empty condition list', () => {
  const definition = validWorkflow()
  const mode = definition.modes[0]!
  definition.modes = [{ ...mode, steps: [{ step: 'score', when: [] }] }]
  expect(validateWorkflowDefinition(definition, database()).join('\n')).toContain(
    'when must be a non-empty condition list',
  )
})
