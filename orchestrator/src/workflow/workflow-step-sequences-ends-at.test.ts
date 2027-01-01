import { expect, test } from 'bun:test'
import { validateStepCatalogue } from './step-catalogue.ts'
import type { CatalogueStep } from './step-catalogue-definition.ts'
import type { WorkflowModeStep } from './workflow-definition.ts'
import { validateWorkflowDefinition } from './workflows.ts'

const step = (slug: string): CatalogueStep => ({
  slug,
  title: slug,
  body: 'Record the result.',
  floor: ['recorded-artifact'],
  jobs: [],
  actions: [],
  autonomy: 'auto',
  needs: [],
})
const source = { ...step('choose'), outcomes: ['stop', 'continue'], endsAt: { stop: 'closing' } }
const target = step('closing')
const definition = (steps: WorkflowModeStep[]) => ({
  title: 'Early end',
  description: 'Choose how to finish.',
  arguments: [],
  modes: [
    { slug: 'feature', title: 'Feature', default: true, steps: ['choose', 'closing'] },
    { slug: 'fix', title: 'Fix', steps },
  ],
})

test.each([
  [{ endsAt: ['closing'] }, 'endsAt must map outcomes to step slugs'],
  [{ endsAt: { unknown: 'closing' } }, "must be one of the step's outcomes"],
  [{ endsAt: { stop: 99 } }, 'must be a well-formed step slug'],
  [{ reenter: { outcome: 'stop', to: 'prior' } }, 'cannot use both endsAt and reenter'],
])('refuses a malformed or conflicting endsAt declaration %#', (patch, message) => {
  expect(
    validateStepCatalogue({ steps: [{ ...source, ...patch }, target] } as never).join('\n'),
  ).toContain(message)
})

test.each([[['choose']], [['closing', 'choose']]])(
  'each mode needs a later endsAt target (%p)',
  (steps) => {
    const errors = validateWorkflowDefinition(definition(steps), undefined, {
      steps: [source, target],
    })
    expect(errors).toContain(
      'mode "fix" step "choose" endsAt outcome "stop" target "closing" must be a later step in the expanded mode',
    )
  },
)

test('refuses an endsAt target with a project default', () => {
  const errors = validateWorkflowDefinition(definition(['choose', 'closing']), undefined, {
    steps: [source, { ...target, projectDefault: 'on' }],
  })
  expect(errors).toContain(
    'mode "fix" step "choose" endsAt outcome "stop" target "closing" must always run; remove projectDefault from "closing" or name another step',
  )
})

test('refuses an endsAt target with a when condition', () => {
  const errors = validateWorkflowDefinition(
    definition(['choose', { step: 'closing', when: { step: 'choose', outcome: ['stop'] } }]),
    undefined,
    { steps: [source, target] },
  )
  expect(errors).toContain(
    'mode "fix" step "choose" endsAt outcome "stop" target "closing" must always run; remove when from "closing" or name another step',
  )
})
