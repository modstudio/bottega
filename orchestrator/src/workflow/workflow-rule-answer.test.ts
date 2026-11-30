import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { renderRefusal } from '../../../shared/refusal.ts'
import {
  productionStepCatalogue,
  promoteStepCatalogueLocal,
  setStepCatalogueLocal,
} from './step-catalogue.ts'
import { awaitWorkflowRuling, composeWorkflowWithCursor } from './workflow-cursor.ts'
import { ruleWorkflow } from './workflow-cursor-ruling.ts'
import { args, context, database } from './workflow-cursor-test.fixture.ts'
import { decideWorkflowRuleAnswer } from './workflow-rule-answer.ts'

test('operator-ruling steps refuse agent answers', async () => {
  const refusal = decideWorkflowRuleAnswer({
    fromOperator: false,
    operatorRuling: true,
  })
  expect(renderRefusal(refusal!)).toContain(`${PLATFORM_SLUG} workflow rule --from-operator`)
  expect(renderRefusal(refusal!)).toContain("another floor's evidence")
  expect(
    decideWorkflowRuleAnswer({
      fromOperator: true,
      operatorRuling: true,
    }),
  ).toBeNull()
  expect(
    decideWorkflowRuleAnswer({
      fromOperator: false,
      operatorRuling: false,
    }),
  ).toBeNull()
})

test('a refused agent answer leaves an operator-ruling question open', async () => {
  const d = database()
  const current = productionStepCatalogue(d).definition
  const draft = setStepCatalogueLocal(
    {
      ...current,
      steps: current.steps.map((step) =>
        step.slug === 'rebase'
          ? {
              ...step,
              floor: ['recorded-artifact'],
              outcomes: ['needed', 'clear'],
              rulingOutcomes: ['needed'],
              operatorRuling: true,
            }
          : step,
      ),
    },
    'operator-ruling fixture',
    'test',
    d,
  )
  promoteStepCatalogueLocal(draft.n, 'operator-ruling fixture', 'test', d)
  await composeWorkflowWithCursor('flow', 'fixture', 'default', args, context, d, {}, {})
  await awaitWorkflowRuling('flow', 'fixture', 'default', args, 'Proceed?', context, d, () => {})

  await expect(
    ruleWorkflow('flow', 'fixture', 'default', args, 'Proceed.', false, 'cli', context, d),
  ).rejects.toThrow('--from-operator')
  expect(d.query('SELECT state,question FROM workflow_cursor').get()).toEqual({
    state: 'awaiting-ruling',
    question: 'Proceed?',
  })
  expect(d.query('SELECT answer,answered_at,closed_at,close_reason FROM question').get()).toEqual({
    answer: null,
    answered_at: null,
    closed_at: null,
    close_reason: null,
  })
  expect(d.query('SELECT count(*) count FROM question_mutation_audit').get()).toEqual({ count: 0 })
})

test('a missing pinned step reports the cursor and step slug', async () => {
  const d = database()
  await composeWorkflowWithCursor('flow', 'fixture', 'default', args, context, d, {}, {})
  await awaitWorkflowRuling('flow', 'fixture', 'default', args, 'Proceed?', context, d, () => {})
  const pinned = d
    .query<{ record_id: string; definition: string }, []>(
      `SELECT v.record_id,v.definition FROM workflow_cursor c
       JOIN step_catalogue_version v ON v.record_id=c.catalogue_version_record_id`,
    )
    .get()!
  const definition = JSON.parse(pinned.definition) as ReturnType<
    typeof productionStepCatalogue
  >['definition']
  definition.steps = definition.steps.filter((step) => step.slug !== 'rebase')
  d.query('UPDATE step_catalogue_version SET definition=? WHERE record_id=?').run(
    JSON.stringify(definition),
    pinned.record_id,
  )

  await expect(
    ruleWorkflow('flow', 'fixture', 'default', args, 'Proceed.', false, 'cli', context, d),
  ).rejects.toThrow(
    'workflow flow for DEV-822 pinned step catalogue does not contain step "rebase"',
  )
})

test('ruleWorkflow refuses misspelled ruling text without recording it', async () => {
  const d = database()
  const misspelling = ['me', 'ida'].join('')
  await composeWorkflowWithCursor('flow', 'fixture', 'default', args, context, d, {}, {})
  await awaitWorkflowRuling('flow', 'fixture', 'default', args, 'Proceed?', context, d, () => {})
  await expect(
    ruleWorkflow(
      'flow',
      'fixture',
      'default',
      args,
      `We saw the ${misspelling} here.`,
      false,
      'cli',
      context,
      d,
    ),
  ).rejects.toThrow(`ruling text:\n"${misspelling}"`)
  expect(d.query('SELECT answer FROM question').get()).toEqual({ answer: null })
})
