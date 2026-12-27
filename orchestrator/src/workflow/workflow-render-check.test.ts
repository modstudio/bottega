import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { testDatabaseFixture } from '../database/test-database.fixture.ts'
import type { WorkflowFactSource } from '../project/project-injection.ts'
import type { Project } from '../project/projects.ts'
import {
  productionStepCatalogue,
  promoteStepCatalogueLocal,
  type StepCatalogueDefinition,
  setStepCatalogueLocal,
} from './step-catalogue.ts'
import {
  checkWorkflowRendering,
  renderCheckRefusal,
  unresolvedWorkflowStepPlaceholders,
  workflowRenderCheckLines,
} from './workflow-render-check.ts'
import { seedWorkflows } from './workflow-seeds.ts'
import { promoteWorkflowLocal, setWorkflowLocal, type WorkflowDefinition } from './workflows.ts'

const workflow = (step: string): WorkflowDefinition => ({
  title: 'Render check',
  description: 'Checks rendering.',
  arguments: [{ name: 'key', required: true, description: 'Task key.' }],
  modes: [{ slug: 'default', title: 'Default', default: true, steps: [step] }],
})

const catalogue = (
  body: string,
  needs: WorkflowFactSource[] = ['tracker'],
): StepCatalogueDefinition => ({
  steps: [
    {
      slug: 'check',
      lifecycle: 'implement',
      title: 'Check',
      body,
      floor: ['recorded-artifact'],
      jobs: [],
      actions: [],
      stage: 'review',
      autonomy: 'auto',
      needs,
    },
  ],
})

const project = (settings: Project['settings']): Project => ({
  recordId: '01990000-0000-7000-8000-000000001214',
  name: 'fixture',
  path: '/fixture',
  stack: 'bun',
  canon: false,
  retiredAt: null,
  settings,
})

const composedWorkflows = (...slugs: string[]): ReadonlyMap<string, ReadonlySet<string>> =>
  new Map([['fixture', new Set(slugs)]])

const database = testDatabaseFixture((d) => {
  seedWorkflows(d)
  d.query(
    'INSERT INTO project (record_id,name,path,stack,settings) VALUES (lower(hex(randomblob(4))) || char(45) || lower(hex(randomblob(2))) || char(45,55) || substr(lower(hex(randomblob(2))),2) || char(45,56) || substr(lower(hex(randomblob(2))),2) || char(45) || lower(hex(randomblob(6))),?,?,?,?)',
  ).run(
    'fixture',
    '/fixture',
    'bun',
    JSON.stringify({
      tracker: { protocol: 'hub' },
      docs: { protocol: 'orch-docs' },
      gate: 'true',
      trunk: 'main',
      release: { rungs: [], mergeMethod: 'squash', requiredChecks: [] },
    }),
  )
})

describe('workflow render check', () => {
  test('passes with conditional and omitted steps in a mode', () => {
    const definition = workflow('check')
    definition.modes[0]!.steps = [
      { sequence: 'checks', omit: ['omitted'] },
      { step: 'conditional', when: { step: 'check', outcome: ['ready'] } },
    ]
    const definitionCatalogue = catalogue('Check.', [])
    definitionCatalogue.steps[0]!.outcomes = ['ready']
    definitionCatalogue.steps.push(
      { ...definitionCatalogue.steps[0]!, slug: 'omitted', outcomes: undefined },
      { ...definitionCatalogue.steps[0]!, slug: 'conditional', outcomes: undefined },
    )
    definitionCatalogue.sequences = [
      { slug: 'checks', title: 'Checks', steps: ['check', 'omitted'] },
    ]
    expect(
      checkWorkflowRendering(
        [{ slug: 'flow', definition }],
        definitionCatalogue,
        [project({})],
        composedWorkflows('flow'),
      ),
    ).toEqual({
      planFailures: [],
      failures: [],
      unresolvedProjects: [],
      notApplicable: [],
      resolutionFailures: [],
    })
  })

  test('returns a blocking failure for each mode a project could not compose', () => {
    const optional = catalogue('Check.', [])
    optional.steps[0]!.projectDefault = 'on'
    optional.steps[0]!.outcomes = ['ready']
    optional.steps.push({ ...optional.steps[0]!, slug: 'after', projectDefault: undefined })
    const definition: WorkflowDefinition = {
      ...workflow('check'),
      modes: [
        { slug: 'empty', title: 'Empty', default: true, steps: ['check'] },
        {
          slug: 'dependent',
          title: 'Dependent',
          steps: ['check', { step: 'after', when: { step: 'check', outcome: ['ready'] } }],
        },
      ],
    }

    const result = checkWorkflowRendering(
      [{ slug: 'flow', definition }],
      optional,
      [project({ steps: { check: 'off' } })],
      composedWorkflows(),
    )

    expect(result.planFailures.map(({ mode, reason }) => [mode, reason.split(';')[0]])).toEqual([
      ['empty', 'workflow "flow" mode "empty" has every step off for project fixture'],
      ['dependent', 'step "after" depends on step "check", which is off for project fixture'],
    ])
    expect(renderCheckRefusal(result)).toContain(
      '- project fixture, workflow flow, mode empty: workflow "flow"',
    )
    expect(workflowRenderCheckLines(result)).toHaveLength(2)
  })

  test('reports an optional-fact placeholder only when the resolved project lacks it', () => {
    const definition = workflow('check')
    const missing = unresolvedWorkflowStepPlaceholders(
      'render-check',
      definition,
      catalogue('Use {{tracker.server}}.'),
      {
        project: 'fixture',
        arguments: { key: 'DEV-1' },
        facts: { tracker: { protocol: 'hub' } },
      },
    )
    const present = unresolvedWorkflowStepPlaceholders(
      'render-check',
      definition,
      catalogue('Use {{tracker.server}}.'),
      {
        project: 'fixture',
        arguments: { key: 'DEV-1' },
        facts: { tracker: { protocol: 'workspace-mcp', server: 'fixture' } },
      },
    )

    expect(missing).toEqual([
      {
        project: 'fixture',
        workflow: 'render-check',
        mode: 'default',
        step: 'check',
        field: 'body',
        placeholder: 'tracker.server',
      },
    ])
    expect(present).toEqual([])
  })

  test('reports an unrenderable step reached only through a sequence', () => {
    const definition = workflow('check')
    definition.modes[0]!.steps = [{ sequence: 'checks' }]
    const sequencedCatalogue = catalogue('Use {{tracker.server}}.')
    sequencedCatalogue.sequences = [{ slug: 'checks', title: 'Checks', steps: ['check'] }]

    const result = checkWorkflowRendering(
      [{ slug: 'sequenced', definition }],
      sequencedCatalogue,
      [project({ tracker: { protocol: 'hub' } })],
      composedWorkflows('sequenced'),
    )

    expect(result.failures).toEqual([
      {
        project: 'fixture',
        workflow: 'sequenced',
        mode: 'default',
        step: 'check',
        field: 'body',
        placeholder: 'tracker.server',
      },
    ])
  })

  test('reports a project whose required facts cannot resolve once instead of counting it clean', () => {
    const result = checkWorkflowRendering(
      [
        { slug: 'first', definition: workflow('check') },
        { slug: 'second', definition: workflow('check') },
      ],
      catalogue('Use {{tracker.protocol}}.'),
      [project({})],
      composedWorkflows('first', 'second'),
    )

    expect(result.failures).toEqual([])
    expect(result.resolutionFailures).toEqual([])
    expect(result.unresolvedProjects).toEqual([
      {
        project: 'fixture',
        workflows: ['first', 'second'],
        facts: [
          `tracker; set with: ${PLATFORM_SLUG} project set fixture --settings '{"tracker":{"protocol":"<protocol>"}}'`,
        ],
      },
    ])
  })

  test('reports a missing fact from a never-composed workflow as not applicable', () => {
    const result = checkWorkflowRendering(
      [{ slug: 'signal-check', definition: workflow('check') }],
      catalogue('Collect signals.', ['signals']),
      [project({})],
      composedWorkflows(),
    )
    const remedy =
      `signals; set with: ${PLATFORM_SLUG} project set fixture --settings ` +
      `'{"signals":{"sources":[{"name":"<label>","list":"<command-or-tool>"}]}}'`

    expect(result.unresolvedProjects).toEqual([])
    expect(result.notApplicable).toEqual([
      { project: 'fixture', workflows: ['signal-check'], facts: [remedy] },
    ])
    expect(workflowRenderCheckLines(result)).toContain(
      `fixture  signal-check  not applicable (never composed): ${remedy}`,
    )
  })

  test('keeps a placeholder failure in a never-composed workflow', () => {
    const result = checkWorkflowRendering(
      [{ slug: 'placeholder-check', definition: workflow('check') }],
      catalogue('Use {{tracker.server}}.'),
      [project({ tracker: { protocol: 'hub' } })],
      composedWorkflows(),
    )

    expect(result.failures).toEqual([
      {
        project: 'fixture',
        workflow: 'placeholder-check',
        mode: 'default',
        step: 'check',
        field: 'body',
        placeholder: 'tracker.server',
      },
    ])
    expect(result.notApplicable).toEqual([])
  })

  test('reports the signals remedy only for a step that declares the fact', () => {
    const definition = workflow('check')
    const missing = checkWorkflowRendering(
      [{ slug: 'signal-check', definition }],
      catalogue('Collect signals.', ['signals']),
      [project({})],
      composedWorkflows('signal-check'),
    )
    const unaffected = checkWorkflowRendering(
      [{ slug: 'plain-check', definition }],
      catalogue('No project facts.', []),
      [project({})],
      composedWorkflows('plain-check'),
    )

    expect(missing.unresolvedProjects).toEqual([
      {
        project: 'fixture',
        workflows: ['signal-check'],
        facts: [
          `signals; set with: ${PLATFORM_SLUG} project set fixture --settings '{"signals":{"sources":[{"name":"<label>","list":"<command-or-tool>"}]}}'`,
        ],
      },
    ])
    expect(missing.notApplicable).toEqual([])
    expect(unaffected.unresolvedProjects).toEqual([])
    expect(unaffected.resolutionFailures).toEqual([])
  })

  test('resolves each step from only that step declared needs', () => {
    const definition: WorkflowDefinition = {
      ...workflow('undeclared'),
      modes: [
        { slug: 'first', title: 'First', default: true, steps: ['undeclared'] },
        { slug: 'second', title: 'Second', steps: ['declared'] },
      ],
    }
    const definitionCatalogue: StepCatalogueDefinition = {
      steps: [
        { ...catalogue('Use {{tracker.protocol}}.', []).steps[0]!, slug: 'undeclared' },
        { ...catalogue('Tracker is declared.').steps[0]!, slug: 'declared' },
      ],
    }

    const result = checkWorkflowRendering(
      [{ slug: 'per-step', definition }],
      definitionCatalogue,
      [project({ tracker: { protocol: 'hub' } })],
      composedWorkflows('per-step'),
    )

    expect(result.failures).toEqual([
      {
        project: 'fixture',
        workflow: 'per-step',
        mode: 'first',
        step: 'undeclared',
        field: 'body',
        placeholder: 'tracker.protocol',
      },
    ])
    expect(result.unresolvedProjects).toEqual([])
    expect(result.resolutionFailures).toEqual([])
  })

  test('reports a non-missing-fact refusal under its own wording', () => {
    const result = checkWorkflowRendering(
      [{ slug: 'invalid-tracker', definition: workflow('check') }],
      catalogue('Use {{tracker.protocol}}.'),
      [project({ tracker: { protocol: 'unsupported' as 'hub' } })],
      composedWorkflows('invalid-tracker'),
    )

    expect(result.unresolvedProjects).toEqual([])
    expect(result.resolutionFailures).toEqual([
      {
        project: 'fixture',
        workflow: 'invalid-tracker',
        mode: 'default',
        step: 'check',
        reason:
          'tracker protocol unsupported has no workflow injection support; set tracker.protocol to one of workspace-mcp, cursor-mcp, array-mcp, hub',
      },
    ])
  })

  test('renders ship-task ship-to steps when every release rung is on demand', () => {
    const definition: WorkflowDefinition = {
      title: 'Ship task',
      description: 'Ships a task.',
      arguments: [
        { name: 'key', required: true, description: 'Task key.' },
        { name: 'depth', required: false, description: 'Last release rung to reach.' },
      ],
      modes: [
        {
          slug: 'full',
          title: 'Full',
          default: true,
          steps: ['merge-pr', 'promote-release', 'close-task'],
        },
        { slug: 'merge', title: 'Merge', steps: ['merge-pr'] },
      ],
    }
    const shipCatalogue: StepCatalogueDefinition = {
      steps: [
        { ...catalogue('Merge.').steps[0]!, slug: 'merge-pr', needs: ['release', 'ship-to'] },
        {
          ...catalogue('Promote.').steps[0]!,
          slug: 'promote-release',
          needs: ['release', 'ship-to'],
        },
        {
          ...catalogue('Close.').steps[0]!,
          slug: 'close-task',
          needs: ['release', 'tracker', 'ship-to'],
        },
      ],
    }
    const result = checkWorkflowRendering(
      [{ slug: 'ship-task', definition }],
      shipCatalogue,
      [
        project({
          release: {
            rungs: [{ name: 'hosted-api', branch: 'main', onDemand: true }],
            mergeMethod: 'squash',
            requiredChecks: [],
          },
          tracker: {
            protocol: 'hub',
            states: { review: 'review', done: 'done' },
          },
        }),
      ],
      composedWorkflows('ship-task'),
    )

    expect(result).toEqual({
      planFailures: [],
      failures: [],
      unresolvedProjects: [],
      notApplicable: [],
      resolutionFailures: [],
    })
  })

  test('reports a floor placeholder that resolves to an invalid floor kind', () => {
    const badFloor = catalogue('Body renders.')
    badFloor.steps[0]!.floor = ['{{tracker.server}}']
    const result = checkWorkflowRendering(
      [{ slug: 'invalid-floor', definition: workflow('check') }],
      badFloor,
      [project({ tracker: { protocol: 'workspace-mcp' } })],
      composedWorkflows('invalid-floor'),
    )

    expect(result.failures).toEqual([
      {
        project: 'fixture',
        workflow: 'invalid-floor',
        mode: 'default',
        step: 'check',
        field: 'floor',
        placeholder: 'tracker.server',
      },
    ])
  })

  test('catalogue and workflow promotion refuse an unrenderable candidate with the remedy', () => {
    const catalogueDatabase = database()
    const current = productionStepCatalogue(catalogueDatabase).definition
    const safeCatalogue = setStepCatalogueLocal(
      { steps: [...current.steps, ...catalogue('Read the tracker facts.').steps] },
      'add safe render step',
      'test',
      catalogueDatabase,
    )
    promoteStepCatalogueLocal(
      safeCatalogue.n,
      'publish safe render step',
      'test',
      catalogueDatabase,
    )
    const safeWorkflow = setWorkflowLocal(
      'catalogue-render-guard',
      workflow('check'),
      'add render workflow',
      'test',
      catalogueDatabase,
    )
    promoteWorkflowLocal(
      'catalogue-render-guard',
      safeWorkflow.n,
      'publish render workflow',
      'test',
      catalogueDatabase,
    )
    const badCatalogue = setStepCatalogueLocal(
      {
        steps: productionStepCatalogue(catalogueDatabase).definition.steps.map((step) =>
          step.slug === 'check' ? { ...step, body: 'Use {{tracker.server}}.' } : step,
        ),
      },
      'make render step unrenderable',
      'test',
      catalogueDatabase,
    )

    expect(() =>
      promoteStepCatalogueLocal(
        badCatalogue.n,
        'publish unrenderable step',
        'test',
        catalogueDatabase,
      ),
    ).toThrow(
      'project fixture, workflow catalogue-render-guard, mode default, step check, field body, placeholder tracker.server',
    )
    expect(() =>
      promoteStepCatalogueLocal(
        badCatalogue.n,
        'publish unrenderable step',
        'test',
        catalogueDatabase,
      ),
    ).toThrow("fix the step body or the project's register entry")

    const workflowDatabase = database()
    const catalogueWithBadStep = setStepCatalogueLocal(
      {
        steps: [
          ...productionStepCatalogue(workflowDatabase).definition.steps,
          ...catalogue('Use {{tracker.server}}.').steps,
        ],
      },
      'add unreferenced render step',
      'test',
      workflowDatabase,
    )
    promoteStepCatalogueLocal(
      catalogueWithBadStep.n,
      'publish unreferenced render step',
      'test',
      workflowDatabase,
    )
    const badWorkflow = setWorkflowLocal(
      'workflow-render-guard',
      workflow('check'),
      'add unrenderable workflow',
      'test',
      workflowDatabase,
    )

    expect(() =>
      promoteWorkflowLocal(
        'workflow-render-guard',
        badWorkflow.n,
        'publish unrenderable workflow',
        'test',
        workflowDatabase,
      ),
    ).toThrow(
      'project fixture, workflow workflow-render-guard, mode default, step check, field body, placeholder tracker.server',
    )
    expect(() =>
      promoteWorkflowLocal(
        'workflow-render-guard',
        badWorkflow.n,
        'publish unrenderable workflow',
        'test',
        workflowDatabase,
      ),
    ).toThrow("fix the step body or the project's register entry")
  })

  for (const [label, field, changedStep] of [
    ['floor', 'floor', { floor: ['{{tracker.server}}'] }],
    ['expectedStatus', 'expectedStatus', { expectedStatus: '{{tracker.server}}' }],
    ['expectedStatus list', 'expectedStatus', { expectedStatus: ['review', '{{tracker.server}}'] }],
  ] as const) {
    test(`both promotion guards refuse an unrenderable ${label}`, () => {
      const catalogueDatabase = database()
      const current = productionStepCatalogue(catalogueDatabase).definition
      const safeCatalogue = setStepCatalogueLocal(
        { steps: [...current.steps, ...catalogue('Body renders.').steps] },
        'add safe field render step',
        'test',
        catalogueDatabase,
      )
      promoteStepCatalogueLocal(
        safeCatalogue.n,
        'publish safe field render step',
        'test',
        catalogueDatabase,
      )
      const safeWorkflow = setWorkflowLocal(
        'catalogue-field-render-guard',
        workflow('check'),
        'add field render workflow',
        'test',
        catalogueDatabase,
      )
      promoteWorkflowLocal(
        'catalogue-field-render-guard',
        safeWorkflow.n,
        'publish field render workflow',
        'test',
        catalogueDatabase,
      )
      const badCatalogue = setStepCatalogueLocal(
        {
          steps: productionStepCatalogue(catalogueDatabase).definition.steps.map((step) =>
            step.slug === 'check' ? { ...step, ...changedStep } : step,
          ),
        },
        'make field unrenderable',
        'test',
        catalogueDatabase,
      )

      expect(() =>
        promoteStepCatalogueLocal(badCatalogue.n, 'publish bad field', 'test', catalogueDatabase),
      ).toThrow(
        `project fixture, workflow catalogue-field-render-guard, mode default, step check, field ${field}, placeholder tracker.server`,
      )
      expect(() =>
        promoteStepCatalogueLocal(badCatalogue.n, 'publish bad field', 'test', catalogueDatabase),
      ).toThrow("fix the step body or the project's register entry")

      const workflowDatabase = database()
      const badStep = { ...catalogue('Body renders.').steps[0]!, ...changedStep }
      const catalogueWithBadStep = setStepCatalogueLocal(
        {
          steps: [...productionStepCatalogue(workflowDatabase).definition.steps, badStep],
        },
        'add unreferenced bad field step',
        'test',
        workflowDatabase,
      )
      promoteStepCatalogueLocal(
        catalogueWithBadStep.n,
        'publish unreferenced bad field step',
        'test',
        workflowDatabase,
      )
      const badWorkflow = setWorkflowLocal(
        'workflow-field-render-guard',
        workflow('check'),
        'add bad field workflow',
        'test',
        workflowDatabase,
      )

      expect(() =>
        promoteWorkflowLocal(
          'workflow-field-render-guard',
          badWorkflow.n,
          'publish bad field workflow',
          'test',
          workflowDatabase,
        ),
      ).toThrow(
        `project fixture, workflow workflow-field-render-guard, mode default, step check, field ${field}, placeholder tracker.server`,
      )
      expect(() =>
        promoteWorkflowLocal(
          'workflow-field-render-guard',
          badWorkflow.n,
          'publish bad field workflow',
          'test',
          workflowDatabase,
        ),
      ).toThrow("fix the step body or the project's register entry")
    })
  }
})
