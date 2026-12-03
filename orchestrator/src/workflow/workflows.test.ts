import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { catalogueStepsForAutonomy } from './autonomy.ts'
import { resolveProjectAutonomy } from './autonomy-scopes.ts'
import {
  productionStepCatalogue,
  promoteStepCatalogueLocal,
  setStepCatalogueLocal,
} from './step-catalogue.ts'
import { database } from './workflow-cursor-test.fixture.ts'
import { renderWorkflowComposition } from './workflow-render.ts'
import {
  composeWorkflow,
  getWorkflowStep,
  importWorkflowLocal,
  promoteWorkflowLocal,
  resolvedWorkflowVersions,
  setWorkflowLocal,
  showResolvedWorkflow,
  validateWorkflowDefinition,
  type WorkflowDefinition,
} from './workflows.ts'
import { promotePlanTaskFixture, releaseFixture, validWorkflow } from './workflows-test.fixture.ts'

describe('workflow definition validation', () => {
  test('accepts catalogue references and rejects inline or missing steps', () => {
    const d = database()
    expect(validateWorkflowDefinition(validWorkflow(), d)).toEqual([])
    expect(validateWorkflowDefinition({ ...validWorkflow(), steps: [] }, d)).toContain(
      'steps belongs in the shared step catalogue',
    )
    const missing = validWorkflow()
    missing.modes[0]!.steps = ['absent']
    expect(validateWorkflowDefinition(missing, d).join('\n')).toContain('references missing step')
  })
  test('refuses an invalid entry and a sequence expansion with a duplicate step', () => {
    const d = database()
    const current = productionStepCatalogue(d).definition
    const catalogue = setStepCatalogueLocal(
      {
        steps: current.steps,
        sequences: [{ slug: 'quality', title: 'Quality', steps: ['lens', 'score'] }],
      },
      'sequence fixture',
      'test',
      d,
    )
    promoteStepCatalogueLocal(catalogue.n, 'publish', 'test', d)
    expect(
      validateWorkflowDefinition(
        {
          ...validWorkflow(),
          modes: [{ ...validWorkflow().modes[0]!, steps: [{ step: 'lens' }] }],
        },
        d,
      ).join('\n'),
    ).toContain('must be a step slug or exactly')
    expect(
      validateWorkflowDefinition(
        {
          ...validWorkflow(),
          modes: [{ ...validWorkflow().modes[0]!, steps: ['lens', { sequence: 'quality' }] }],
        },
        d,
      ).join('\n'),
    ).toContain('expands to duplicate step "lens"')
  })
  test('validates omitted sequence members and conditional predecessors and outcomes', () => {
    const d = database()
    const current = productionStepCatalogue(d).definition
    const catalogue = setStepCatalogueLocal(
      {
        steps: current.steps.map((step) =>
          step.slug === 'lens' ? { ...step, outcomes: ['needed', 'clear'] } : step,
        ),
        sequences: [{ slug: 'quality', title: 'Quality', steps: ['lens', 'score'] }],
      },
      'conditional fixture',
      'test',
      d,
    )
    promoteStepCatalogueLocal(catalogue.n, 'publish', 'test', d)
    const mode = validWorkflow().modes[0]!
    expect(
      validateWorkflowDefinition(
        {
          ...validWorkflow(),
          modes: [{ ...mode, steps: [{ sequence: 'quality', omit: ['absent'] }] }],
        },
        d,
      ).join('\n'),
    ).toContain('cannot omit non-member step "absent"')
    expect(
      validateWorkflowDefinition(
        {
          ...validWorkflow(),
          modes: [
            {
              ...mode,
              steps: [{ step: 'score', when: { step: 'complete', outcome: ['done'] } }, 'complete'],
            },
          ],
        },
        d,
      ).join('\n'),
    ).toContain('must be an earlier step')
    expect(
      validateWorkflowDefinition(
        {
          ...validWorkflow(),
          modes: [
            {
              ...mode,
              steps: ['lens', { step: 'score', when: { step: 'lens', outcome: ['unknown'] } }],
            },
          ],
        },
        d,
      ).join('\n'),
    ).toContain('names undeclared outcome "unknown"')
    expect(
      validateWorkflowDefinition(
        {
          ...validWorkflow(),
          modes: [{ ...mode, steps: [{ step: 'score', when: [] }] }],
        },
        d,
      ).join('\n'),
    ).toContain('when must be a non-empty condition list')
  })
  test('validates modes and arguments', () => {
    const d = database(),
      definition = validWorkflow()
    definition.modes.push({ slug: 'other', title: 'Other', default: true, steps: ['lens'] })
    expect(validateWorkflowDefinition(definition, d)).toContain(
      'exactly one default mode is allowed',
    )
  })
  test('accepts boolean rebind and refuses malformed or key rebind declarations', () => {
    const d = database()
    expect(
      validateWorkflowDefinition(
        {
          ...validWorkflow(),
          arguments: [
            { name: 'key', required: true, description: 'Task key' },
            { name: 'worktree', required: true, description: 'Worktree path', rebind: true },
          ],
        },
        d,
      ),
    ).toEqual([])
    expect(
      validateWorkflowDefinition(
        {
          ...validWorkflow(),
          arguments: [
            { name: 'key', required: true, description: 'Task key' },
            { name: 'worktree', required: true, description: 'Worktree path', rebind: 'yes' },
          ],
        },
        d,
      ),
    ).toContain('argument "worktree" rebind must be a boolean')
    expect(
      validateWorkflowDefinition(
        {
          ...validWorkflow(),
          arguments: [{ name: 'key', required: true, description: 'Task key', rebind: true }],
        },
        d,
      ),
    ).toContain('argument "key" cannot declare rebind')
  })
  test('validates the workflow default preset', () => {
    const d = database()
    expect(
      validateWorkflowDefinition({ ...validWorkflow(), defaultPreset: 'autonomous' }, d),
    ).toEqual([])
    expect(
      validateWorkflowDefinition({ ...validWorkflow(), defaultPreset: 'automatic' }, d),
    ).toContain('defaultPreset must be manual, guided, or autonomous')
  })
  test('refuses malformed or undeclared mode requirements', () => {
    const d = database()
    expect(
      validateWorkflowDefinition(
        { ...validWorkflow(), modes: [{ ...validWorkflow().modes[0]!, requires: ['absent'] }] },
        d,
      ),
    ).toContain('mode "default" requires undeclared argument "absent"')
    expect(
      validateWorkflowDefinition(
        { ...validWorkflow(), modes: [{ ...validWorkflow().modes[0]!, requires: 'key' }] },
        d,
      ),
    ).toContain('mode "default" requires must be a string array')
  })
  test('reserves workflow prompt argument names', () => {
    const d = database(),
      definition = validWorkflow()
    definition.arguments.push(
      { name: 'mode', required: false, description: 'Mode.' },
      { name: 'project', required: false, description: 'Project.' },
      { name: 'autonomy', required: false, description: 'Autonomy.' },
    )
    expect(validateWorkflowDefinition(definition, d)).toEqual(
      expect.arrayContaining([
        'argument name "mode" is reserved for the workflow prompt',
        'argument name "project" is reserved for the workflow prompt',
        'argument name "autonomy" is reserved for the workflow prompt',
      ]),
    )
  })
})

describe('workflow versions and project composition', () => {
  test('composition carries a hosted fallback note only when the resolution has one', async () => {
    const d = database()
    const state = mkdtempSync(join(tmpdir(), 'workflow-compose-autonomy-'))
    const environment = {
      BOTTEGA_CONFIG_HOME: join(state, 'config'),
      BOTTEGA_STATE_HOME: state,
    }
    let hostedAvailable = false
    const clientFactory = () =>
      ({
        listEntries: async () => {
          if (!hostedAvailable) throw new Error('offline')
          return []
        },
      }) as never
    const steps = catalogueStepsForAutonomy(productionStepCatalogue(d).definition.steps)
    const fallback = await resolveProjectAutonomy(
      'fixture',
      'flow',
      undefined,
      steps,
      {},
      clientFactory,
      d,
      environment,
    )
    const reason =
      'hosted autonomy settings unavailable: offline; resolved from local and project scopes, then built-in'
    const fallbackComposition = composeWorkflow(
      'flow',
      'fixture',
      'default',
      { key: 'DEV-2176', branch: 'DEV-2176-work', worktree: '/tmp/work' },
      d,
      {},
      fallback,
    )

    expect(fallbackComposition.autonomyNote).toBe(reason)
    expect(renderWorkflowComposition(fallbackComposition)).toContain(reason)

    hostedAvailable = true
    const available = await resolveProjectAutonomy(
      'fixture',
      'flow',
      undefined,
      steps,
      {},
      clientFactory,
      d,
      environment,
    )
    const availableComposition = composeWorkflow(
      'flow',
      'fixture',
      'default',
      { key: 'DEV-2176', branch: 'DEV-2176-work', worktree: '/tmp/work' },
      d,
      {},
      available,
    )

    expect(availableComposition).not.toHaveProperty('autonomyNote')
    expect(renderWorkflowComposition(availableComposition)).not.toContain(
      'hosted autonomy settings unavailable:',
    )
  })

  test('separate ship-to and tracker needs do not require a tracker review state', () => {
    const d = database()
    const current = productionStepCatalogue(d).definition
    const catalogue = setStepCatalogueLocal(
      {
        steps: [
          ...current.steps,
          {
            slug: 'only-ship-to',
            stage: 'ship',
            title: 'Only ship-to',
            body: 'Ship to {{shipTo.level}}.',
            floor: ['command-exit'],
            jobs: [],
            actions: [],
            autonomy: 'auto',
            needs: ['ship-to'],
          },
          {
            slug: 'only-tracker',
            stage: 'ship',
            title: 'Only tracker',
            body: 'Use {{tracker.kind}}.',
            floor: ['tracker-transition'],
            jobs: [],
            actions: [],
            autonomy: 'auto',
            needs: ['tracker'],
          },
        ],
      },
      'separate ship-to and tracker fixtures',
      'test',
      d,
    )
    promoteStepCatalogueLocal(catalogue.n, 'publish', 'test', d)
    const workflow = setWorkflowLocal(
      'separate-ship-to-tracker',
      {
        title: 'Separate ship-to and tracker',
        description: 'Keep step needs separate.',
        arguments: [],
        modes: [
          {
            slug: 'default',
            title: 'Default',
            default: true,
            steps: ['only-ship-to', 'only-tracker'],
          },
        ],
      },
      'separate ship-to and tracker fixtures',
      'test',
      d,
    )
    promoteWorkflowLocal('separate-ship-to-tracker', workflow.n, 'publish', 'test', d)
    d.query('UPDATE project SET settings=? WHERE name=?').run(
      JSON.stringify({
        tracker: {
          protocol: 'workspace-mcp',
          states: { completed: 'done' },
          writeStates: { done: 'completed' },
        },
        release: releaseFixture,
        docs: { protocol: 'orch-docs' },
      }),
      'fixture',
    )
    const autonomy = {
      layers: [],
      steps: {
        'only-ship-to': { value: 'auto' as const, scope: 'test' },
        'only-tracker': { value: 'auto' as const, scope: 'test' },
      },
      rulings: { value: 'agent' as const, scope: 'test' },
      shipTo: { value: 'trunk' as const, scope: 'project' },
    }

    const composed = composeWorkflow(
      'separate-ship-to-tracker',
      'fixture',
      undefined,
      {},
      d,
      {},
      autonomy,
    )
    const shipStep = getWorkflowStep(
      'separate-ship-to-tracker',
      'fixture',
      'only-ship-to',
      {},
      d,
      {},
      autonomy,
    )
    const trackerStep = getWorkflowStep(
      'separate-ship-to-tracker',
      'fixture',
      'only-tracker',
      {},
      d,
      {},
      autonomy,
    )

    expect(composed.facts.shipTo).toEqual(shipStep.facts.shipTo)
    expect(composed.facts.shipTo).not.toHaveProperty('closeState')
    expect(composed.facts.tracker).toEqual(trackerStep.facts.tracker)
  })

  test('renders the registered name through the built-in project placeholder', () => {
    const d = database()
    const current = productionStepCatalogue(d).definition
    const catalogue = setStepCatalogueLocal(
      {
        steps: current.steps.map((step) =>
          step.slug === 'lens' ? { ...step, body: 'Check {{project}}.' } : step,
        ),
      },
      'project placeholder fixture',
      'test',
      d,
    )
    promoteStepCatalogueLocal(catalogue.n, 'publish', 'test', d)

    expect(
      getWorkflowStep(
        'flow',
        'fixture',
        'lens',
        { key: 'DEV-1', branch: 'DEV-1-work', worktree: '/work' },
        d,
      ).body,
    ).toBe('Check fixture.')
  })

  test("a mode's requirements apply to compose and step only in that mode", () => {
    const d = database()
    const draft = setWorkflowLocal(
      'mode-arguments',
      {
        title: 'Mode arguments',
        description: 'Exercises mode arguments.',
        arguments: [{ name: 'key', required: false, description: 'Task key.' }],
        modes: [
          {
            slug: 'required',
            title: 'Required',
            default: true,
            requires: ['key'],
            steps: ['complete'],
          },
          { slug: 'optional', title: 'Optional', steps: ['complete'] },
        ],
      },
      'mode argument fixture',
      'test',
      d,
    )
    promoteWorkflowLocal('mode-arguments', draft.n, 'publish', 'test', d)

    expect(composeWorkflow('mode-arguments', 'fixture', 'required', {}, d).needs.arguments).toEqual(
      [{ name: 'key', description: 'Task key.' }],
    )
    expect(
      composeWorkflow('mode-arguments', 'fixture', 'required', { key: '   ' }, d).needs.arguments,
    ).toEqual([{ name: 'key', description: 'Task key.' }])
    expect(composeWorkflow('mode-arguments', 'fixture', 'optional', {}, d).needs.arguments).toBe(
      undefined,
    )
    expect(() =>
      getWorkflowStep('mode-arguments', 'fixture', 'complete', {}, d, { mode: 'required' }),
    ).toThrow('missing required arguments: key')
    expect(
      getWorkflowStep('mode-arguments', 'fixture', 'complete', {}, d, { mode: 'optional' }).slug,
    ).toBe('complete')
  })

  test('a mode-less step fetch applies requirements from every containing mode', () => {
    const d = database()
    const draft = setWorkflowLocal(
      'mode-less-arguments',
      {
        title: 'Mode-less arguments',
        description: 'Exercises mode-less step arguments.',
        arguments: [{ name: 'key', required: false, description: 'Task key.' }],
        modes: [
          {
            slug: 'a',
            title: 'A',
            default: true,
            requires: ['key'],
            steps: ['complete'],
          },
          { slug: 'b', title: 'B', steps: ['complete'] },
          { slug: 'c', title: 'C', steps: ['score'] },
        ],
      },
      'mode-less argument fixture',
      'test',
      d,
    )
    promoteWorkflowLocal('mode-less-arguments', draft.n, 'publish', 'test', d)

    expect(() => getWorkflowStep('mode-less-arguments', 'fixture', 'complete', {}, d)).toThrow(
      'missing required arguments: key',
    )
    expect(getWorkflowStep('mode-less-arguments', 'fixture', 'score', {}, d).slug).toBe('score')
  })

  test('compose uses a requested draft workflow version instead of production', () => {
    const d = database(),
      draft = setWorkflowLocal(
        'flow',
        {
          ...validWorkflow(),
          modes: [{ slug: 'cohort', title: 'Cohort', default: true, steps: ['lens'] }],
        },
        'draft mode fixture',
        'test',
        d,
      )

    const composed = composeWorkflow('flow', 'fixture', 'cohort', {}, d, {
      version: draft.n,
    })

    expect(composed.workflow.version).toBe(draft.n)
    expect(composed.mode?.slug).toBe('cohort')
    expect(
      getWorkflowStep(
        'flow',
        'fixture',
        'lens',
        { key: 'DEV-794', branch: 'DEV-794-test', worktree: '/tmp/test' },
        d,
        { version: draft.n },
      ).version,
    ).toBe(draft.n)
  })
  test('compose without a workflow version still uses production', () => {
    const d = database(),
      production = showResolvedWorkflow('flow', undefined, null, d),
      draft = setWorkflowLocal('flow', validWorkflow(), 'ignored draft fixture', 'test', d)

    const composed = composeWorkflow('flow', 'fixture', undefined, {}, d)

    expect(draft.n).not.toBe(production.n)
    expect(composed.workflow.version).toBe(production.n)
  })
  test('step successor carries its one-based position and is null at the selected mode end', () => {
    const d = database(),
      args = { key: 'DEV-821', branch: 'DEV-821-test', worktree: '/tmp/test' }

    expect(getWorkflowStep('flow', 'fixture', 'rebase', args, d, { mode: 'default' }).next).toEqual(
      {
        n: 2,
        slug: 'lens',
        title: 'Run independent review lenses',
      },
    )
    expect(
      getWorkflowStep('flow', 'fixture', 'close', args, d, { mode: 'default' }).next,
    ).toBeNull()
  })
  test('compose uses a requested draft catalogue version instead of production', () => {
    const d = database(),
      current = productionStepCatalogue(d).definition,
      lens = current.steps.find((step) => step.slug === 'lens')!,
      catalogue = setStepCatalogueLocal(
        { steps: [...current.steps, { ...lens, slug: 'draft-step', title: 'Draft step' }] },
        'draft catalogue fixture',
        'test',
        d,
      ),
      workflow = importWorkflowLocal(
        'draft-flow',
        {
          ...validWorkflow(),
          modes: [{ slug: 'default', title: 'Default', default: true, steps: ['draft-step'] }],
        },
        'draft workflow fixture',
        'test',
        d,
        catalogue.definition,
      )

    const composed = composeWorkflow('draft-flow', 'fixture', undefined, {}, d, {
      version: workflow.n,
      catalogueVersion: catalogue.n,
    })

    expect(composed.catalogue.version).toBe(catalogue.n)
    expect(composed.steps.map((step) => step.slug)).toEqual(['draft-step'])
    expect(
      getWorkflowStep(
        'draft-flow',
        'fixture',
        'draft-step',
        { key: 'DEV-794', branch: 'DEV-794-test', worktree: '/tmp/test' },
        d,
        { version: workflow.n, catalogueVersion: catalogue.n },
      ).catalogueVersion,
    ).toBe(catalogue.n)
  })
  test('compose refuses a selected mode with a missing catalogue step instead of crashing', () => {
    const d = database()
    const row = d
      .query(
        `SELECT v.record_id,v.definition FROM workflow w JOIN workflow_version v ON v.workflow_record_id=w.record_id
         WHERE w.slug='flow' AND v.status='production'`,
      )
      .get() as { record_id: string; definition: string }
    const definition = JSON.parse(row.definition) as WorkflowDefinition
    definition.modes[0]!.steps = ['missing-compose-step']
    d.query('UPDATE workflow_version SET definition=? WHERE record_id=?').run(
      JSON.stringify(definition),
      row.record_id,
    )

    expect(() => composeWorkflow('flow', 'fixture', undefined, {}, d)).toThrow(
      'workflow "flow" names steps absent from the production catalogue:\n' +
        '- mode "default": "missing-compose-step"\n' +
        'fix: promote a catalogue step with that slug, or set the workflow to a mode that does not use it',
    )
  })
  test('keeps immutable workflow history', () => {
    const d = database(),
      first = setWorkflowLocal('test-flow', validWorkflow(), 'first', 'author', d)
    const changed = validWorkflow()
    changed.title = 'Changed'
    const second = setWorkflowLocal('test-flow', changed, 'second', 'author', d)
    promoteWorkflowLocal('test-flow', first.n, 'publish', 'architect', d)
    promoteWorkflowLocal('test-flow', second.n, 'replace', 'architect', d)
    expect(showResolvedWorkflow('test-flow', first.n, null, d).status).toBe('retired')
    expect(resolvedWorkflowVersions('test-flow', null, d)).toHaveLength(2)
  })
  test('renders the project trunk and refuses a missing trunk with its remedy', () => {
    const d = database()
    d.query('UPDATE project SET settings=? WHERE name=?').run(
      JSON.stringify({ trunk: 'develop', docs: { protocol: 'orch-docs' } }),
      'fixture',
    )
    const current = productionStepCatalogue(d).definition
    const catalogue = setStepCatalogueLocal(
      {
        steps: [
          ...current.steps,
          {
            slug: 'land',
            stage: 'ship',
            title: 'Land',
            body: 'Land on {{trunk}}.',
            floor: ['ruling'],
            jobs: [],
            actions: [],
            autonomy: 'ask',
            needs: ['trunk'],
          },
        ],
      },
      'trunk fixture',
      'test',
      d,
    )
    promoteStepCatalogueLocal(catalogue.n, 'publish', 'test', d)
    const workflow = setWorkflowLocal(
      'land',
      {
        title: 'Land',
        description: 'Land.',
        arguments: [],
        modes: [{ slug: 'default', title: 'Default', default: true, steps: ['land'] }],
      },
      'trunk fixture',
      'test',
      d,
    )
    promoteWorkflowLocal('land', workflow.n, 'publish', 'test', d)

    expect(getWorkflowStep('land', 'fixture', 'land', {}, d).body).toBe('Land on develop.')
    d.query('UPDATE project SET settings=? WHERE name=?').run(
      JSON.stringify({ docs: { protocol: 'orch-docs' } }),
      'fixture',
    )
    expect(() => getWorkflowStep('land', 'fixture', 'land', {}, d)).toThrow(
      `- trunk; set with: ${PLATFORM_SLUG} project set fixture --settings '{"trunk":"<branch>"}'`,
    )
  })
  test('returns only the resolved facts needed by composed steps', () => {
    const d = database()
    d.query('UPDATE project SET settings=? WHERE name=?').run(
      JSON.stringify({ release: releaseFixture, docs: { protocol: 'orch-docs' } }),
      'fixture',
    )
    const current = productionStepCatalogue(d).definition
    const catalogue = setStepCatalogueLocal(
      {
        steps: [
          ...current.steps,
          {
            slug: 'release-facts',
            stage: 'ship',
            title: 'Release facts',
            body: 'Read the release facts.',
            floor: ['ruling'],
            jobs: [],
            actions: [],
            autonomy: 'ask',
            needs: ['release'],
          },
        ],
      },
      'release facts fixture',
      'test',
      d,
    )
    promoteStepCatalogueLocal(catalogue.n, 'publish', 'test', d)
    const workflow = setWorkflowLocal(
      'release-facts',
      {
        title: 'Release facts',
        description: 'Release.',
        arguments: [],
        modes: [
          {
            slug: 'default',
            title: 'Default',
            default: true,
            steps: ['release-facts'],
          },
        ],
      },
      'release facts fixture',
      'test',
      d,
    )
    promoteWorkflowLocal('release-facts', workflow.n, 'publish', 'test', d)

    const facts = composeWorkflow('release-facts', 'fixture', undefined, {}, d).facts
    expect(facts.release!.rungs).toEqual(releaseFixture.rungs)
    expect(facts).toEqual({ release: releaseFixture })
  })
  test('composes dedupe with the workspace tracker search tool', () => {
    const d = database()
    d.query('UPDATE project SET settings=? WHERE name=?').run(
      JSON.stringify({
        docs: { protocol: 'orch-docs' },
        tracker: {
          kind: 'workspace',
          protocol: 'workspace-mcp',
          states: { completed: 'done' },
          writeStates: { done: 'completed' },
        },
      }),
      'fixture',
    )
    const current = productionStepCatalogue(d).definition
    const catalogue = setStepCatalogueLocal(
      {
        steps: [
          ...current.steps,
          {
            slug: 'dedupe',
            stage: 'plan',
            title: 'Dedupe',
            body: 'Search with {{tracker.actions.search}}.',
            floor: ['ruling'],
            jobs: [],
            actions: [],
            autonomy: 'ask',
            needs: ['tracker'],
          },
        ],
      },
      'dedupe fixture',
      'test',
      d,
    )
    promoteStepCatalogueLocal(catalogue.n, 'publish', 'test', d)
    const workflow = setWorkflowLocal(
      'plan-task',
      {
        title: 'Plan task',
        description: 'Plan.',
        arguments: [],
        modes: [{ slug: 'default', title: 'Default', default: true, steps: ['dedupe'] }],
      },
      'dedupe fixture',
      'test',
      d,
    )
    promoteWorkflowLocal('plan-task', workflow.n, 'publish', 'test', d)

    expect(getWorkflowStep('plan-task', 'fixture', 'dedupe', {}, d).body).toBe(
      'Search with list-tasks-tool.',
    )
  })
  test('uses hub state defaults but refuses an absent remote state', () => {
    const d = database()
    promotePlanTaskFixture(d)
    d.query('UPDATE project SET settings=? WHERE name=?').run(
      JSON.stringify({
        tracker: { protocol: 'hub' },
        worktree: { branch: '{key}-orch-{id}' },
      }),
      'fixture',
    )
    expect(
      getWorkflowStep('plan-task', 'fixture', 'injection-start', { key: 'DEV-661' }, d).body,
    ).toContain('Move to active')

    d.query('UPDATE project SET settings=? WHERE name=?').run(
      JSON.stringify({
        tracker: {
          protocol: 'workspace-mcp',
          states: { completed: 'done' },
          writeStates: { done: 'completed' },
        },
        worktree: { branch: '{key}-orch-{id}' },
      }),
      'fixture',
    )
    expect(() =>
      getWorkflowStep('plan-task', 'fixture', 'injection-start', { key: 'DEV-661' }, d),
    ).toThrow('unresolved workflow placeholder "tracker.states.active"')
  })
  test('refuses hostile hub placeholder values and names them', () => {
    const d = database()
    promotePlanTaskFixture(d)
    d.query('UPDATE project SET settings=? WHERE name=?').run(
      JSON.stringify({
        docs: { protocol: 'orch-docs' },
        tracker: { protocol: 'hub' },
        worktree: { branch: '{key}-orch-{id}' },
      }),
      'fixture',
    )
    expect(() =>
      getWorkflowStep('plan-task', 'fixture', 'injection-start', { key: 'DEV-1; cat secrets' }, d),
    ).toThrow('task-key value "DEV-1; cat secrets" does not match task-key grammar')

    d.query('UPDATE project SET name=? WHERE name=?').run('fixture; touch owned', 'fixture')
    expect(() =>
      getWorkflowStep('plan-task', 'fixture; touch owned', 'injection-search', {}, d),
    ).toThrow('project value "fixture; touch owned" does not match project-name grammar')
  })
  test('refuses missing project facts and unresolved placeholders', () => {
    const d = database(),
      args = { key: 'x', branch: 'b', worktree: '/w' }
    d.query("UPDATE project SET settings='{}' WHERE name='fixture'").run()
    expect(() => composeWorkflow('flow', 'fixture', undefined, args, d)).toThrow('gate')
    d.query('UPDATE project SET settings=? WHERE name=?').run(
      JSON.stringify({ gate: 'ok', docs: { protocol: 'orch-docs' } }),
      'fixture',
    )
    const current = productionStepCatalogue(d).definition
    const draft = setStepCatalogueLocal(
      {
        steps: current.steps.map((step) =>
          step.slug === 'lens' ? { ...step, body: '{{unknown}}' } : step,
        ),
      },
      'placeholder fixture',
      'a',
      d,
    )
    expect(() => promoteStepCatalogueLocal(draft.n, 'publish', 'a', d)).toThrow(
      'workflow flow, mode default, step lens, field body, placeholder unknown',
    )
  })
  test('an unresolved declared argument placeholder names the late-argument remedy', () => {
    const d = database(),
      current = productionStepCatalogue(d).definition
    const catalogue = setStepCatalogueLocal(
      {
        steps: [
          ...current.steps,
          {
            slug: 'late-argument',
            stage: 'plan',
            title: 'Late argument',
            body: 'Use {{branch}}.',
            floor: ['recorded-artifact'],
            jobs: [],
            actions: [],
            autonomy: 'auto',
            needs: [],
          },
        ],
      },
      'late argument fixture',
      'test',
      d,
    )
    promoteStepCatalogueLocal(catalogue.n, 'publish', 'test', d)
    const workflow = setWorkflowLocal(
      'late-argument',
      {
        title: 'Late argument',
        description: 'Use an argument later.',
        arguments: [{ name: 'branch', required: false, description: 'Branch.' }],
        modes: [{ slug: 'default', title: 'Default', default: true, steps: ['late-argument'] }],
      },
      'late argument fixture',
      'test',
      d,
    )
    promoteWorkflowLocal('late-argument', workflow.n, 'publish', 'test', d)

    expect(() =>
      getWorkflowStep('late-argument', 'fixture', 'late-argument', {}, d, { mode: 'default' }),
    ).toThrow(
      'unresolved workflow placeholder "branch"; pass --arg branch=<value> on this step or next call',
    )
  })
  test('catalogue promotion refuses dropping a production workflow step', () => {
    const d = database(),
      current = productionStepCatalogue(d).definition
    const draft = setStepCatalogueLocal(
      { steps: current.steps.filter((step) => step.slug !== 'lens') },
      'drop lens',
      'a',
      d,
    )
    expect(() => promoteStepCatalogueLocal(draft.n, 'publish', 'a', d)).toThrow('flow: lens')
  })
  test('workflow promotion refuses a draft whose step the catalogue has since dropped', () => {
    const d = database(),
      current = productionStepCatalogue(d).definition,
      lens = current.steps.find((step) => step.slug === 'lens')!
    const withTemp = setStepCatalogueLocal(
      { steps: [...current.steps, { ...lens, slug: 'temp' }] },
      'add temp',
      'a',
      d,
    )
    promoteStepCatalogueLocal(withTemp.n, 'publish', 'a', d)
    const definition = validWorkflow()
    definition.modes[0]!.steps = ['temp']
    const draft = setWorkflowLocal('stale-flow', definition, 'uses temp', 'a', d)
    const withoutTemp = setStepCatalogueLocal({ steps: current.steps }, 'drop temp', 'a', d)
    promoteStepCatalogueLocal(withoutTemp.n, 'publish', 'a', d)
    expect(() => promoteWorkflowLocal('stale-flow', draft.n, 'publish', 'a', d)).toThrow(
      'invalid workflow definition:\n- mode "default" references missing step "temp"',
    )
  })
  test('promotion guards preserve production sequence references', () => {
    const d = database()
    const current = productionStepCatalogue(d).definition
    const withSequence = setStepCatalogueLocal(
      {
        steps: current.steps,
        sequences: [{ slug: 'quality', title: 'Quality', steps: ['lens', 'score'] }],
      },
      'add sequence',
      'test',
      d,
    )
    promoteStepCatalogueLocal(withSequence.n, 'publish', 'test', d)
    const definition = {
      ...validWorkflow(),
      modes: [{ ...validWorkflow().modes[0]!, steps: [{ sequence: 'quality' }] }],
    }
    const flow = setWorkflowLocal('sequence-guard', definition, 'use sequence', 'test', d)
    promoteWorkflowLocal('sequence-guard', flow.n, 'publish', 'test', d)
    const withoutSequence = setStepCatalogueLocal(
      { steps: current.steps },
      'drop sequence',
      'test',
      d,
    )
    expect(() => promoteStepCatalogueLocal(withoutSequence.n, 'publish', 'test', d)).toThrow(
      'sequence "quality" is absent from the catalogue',
    )
  })

  test('catalogue promotion preserves a step reached through a production sequence', () => {
    const d = database()
    const current = productionStepCatalogue(d).definition
    const lens = current.steps.find(({ slug }) => slug === 'lens')!
    const withSequence = setStepCatalogueLocal(
      {
        steps: [...current.steps, { ...lens, slug: 'sequence-only' }],
        sequences: [{ slug: 'quality', title: 'Quality', steps: ['sequence-only'] }],
      },
      'add sequence step',
      'test',
      d,
    )
    promoteStepCatalogueLocal(withSequence.n, 'publish', 'test', d)
    const flow = setWorkflowLocal(
      'sequence-step-guard',
      {
        ...validWorkflow(),
        modes: [{ ...validWorkflow().modes[0]!, steps: [{ sequence: 'quality' }] }],
      },
      'use sequence',
      'test',
      d,
    )
    promoteWorkflowLocal('sequence-step-guard', flow.n, 'publish', 'test', d)
    const withoutReachedStep = setStepCatalogueLocal(
      {
        steps: current.steps,
        sequences: [{ slug: 'quality', title: 'Quality', steps: ['lens'] }],
      },
      'drop reached step',
      'test',
      d,
    )
    expect(() => promoteStepCatalogueLocal(withoutReachedStep.n, 'publish', 'test', d)).toThrow(
      'sequence-step-guard: sequence-only',
    )
  })

  test('workflow promotion refuses a sequence absent from production', () => {
    const d = database()
    const current = productionStepCatalogue(d).definition
    const withSequence = setStepCatalogueLocal(
      {
        steps: current.steps,
        sequences: [{ slug: 'quality', title: 'Quality', steps: ['lens'] }],
      },
      'add sequence',
      'test',
      d,
    )
    promoteStepCatalogueLocal(withSequence.n, 'publish', 'test', d)
    const draft = setWorkflowLocal(
      'sequence-draft',
      {
        ...validWorkflow(),
        modes: [{ ...validWorkflow().modes[0]!, steps: [{ sequence: 'quality' }] }],
      },
      'use sequence',
      'test',
      d,
    )
    const withoutSequence = setStepCatalogueLocal(
      { steps: current.steps },
      'drop unused sequence',
      'test',
      d,
    )
    promoteStepCatalogueLocal(withoutSequence.n, 'publish', 'test', d)
    expect(() => promoteWorkflowLocal('sequence-draft', draft.n, 'publish', 'test', d)).toThrow(
      'sequence "quality" is absent from the catalogue',
    )
  })
})
