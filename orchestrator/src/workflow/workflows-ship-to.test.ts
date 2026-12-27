import type { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { testDatabaseFixture } from '../database/test-database.fixture.ts'
import {
  productionStepCatalogue,
  promoteStepCatalogueLocal,
  setStepCatalogueLocal,
} from './step-catalogue.ts'
import { seedWorkflows } from './workflow-seeds.ts'
import {
  composeWorkflow,
  getWorkflowStep,
  promoteWorkflowLocal,
  setWorkflowLocal,
} from './workflows.ts'
import { releaseFixture } from './workflows-test.fixture.ts'

const database = testDatabaseFixture((d) => {
  seedWorkflows(d)
  d.query(
    'INSERT INTO project (record_id,name,path,stack,settings) VALUES (lower(hex(randomblob(4))) || char(45) || lower(hex(randomblob(2))) || char(45,55) || substr(lower(hex(randomblob(2))),2) || char(45,56) || substr(lower(hex(randomblob(2))),2) || char(45) || lower(hex(randomblob(6))),?,?,?,?)',
  ).run(
    'fixture',
    '/fixture',
    'bun',
    JSON.stringify({
      gate: 'bun run check',
      trunk: 'develop',
      docs: { protocol: 'orch-docs' },
      tracker: { protocol: 'hub' },
    }),
  )
})

const publishShipToFixture = (
  d: Database,
  needs: string[] = ['tracker', 'ship-to'],
  floor?: string,
) => {
  const current = productionStepCatalogue(d).definition
  const catalogue = setStepCatalogueLocal(
    {
      steps: [
        ...current.steps,
        {
          slug: 'ship-to-fixture',
          lifecycle: 'implement',
          stage: 'ship',
          title: 'Ship-to fixture',
          body: needs.includes('tracker')
            ? 'Close at {{shipTo.closeState}} with {{shipTo.remainingText}} remaining.'
            : 'Ship to {{shipTo.level}}.',
          ...(needs.includes('tracker') ? { expectedStatus: '{{shipTo.closeState}}' } : {}),
          floor: [
            floor ?? (needs.includes('tracker') ? '{{shipTo.closeFloor}}' : 'tracker-transition'),
          ],
          ...(needs.includes('tracker') ? { operatorRuling: true } : {}),
          jobs: [],
          actions: [],
          autonomy: 'auto',
          needs,
        },
      ],
    },
    'ship-to fixture',
    'test',
    d,
  )
  promoteStepCatalogueLocal(catalogue.n, 'publish', 'test', d)
  const workflow = setWorkflowLocal(
    'ship-to-fixture',
    {
      title: 'Ship-to fixture',
      description: 'Ship.',
      arguments: [{ name: 'depth', required: false, description: 'Last rung.' }],
      modes: [
        {
          slug: 'default',
          title: 'Default',
          default: true,
          steps: ['ship-to-fixture'],
        },
      ],
    },
    'ship-to fixture',
    'test',
    d,
  )
  promoteWorkflowLocal('ship-to-fixture', workflow.n, 'publish', 'test', d)
}

const shipToAutonomy = (level: 'branch' | 'trunk' | 'production') => ({
  layers: [],
  steps: { 'ship-to-fixture': { value: 'auto' as const, scope: 'test' } },
  rulings: { value: 'agent' as const, scope: 'test' },
  shipTo: { value: level, scope: 'session' },
})

describe('ship-to workflow composition', () => {
  test.each([
    ['trunk', [{ name: 'production', branch: 'production' }], 'review', 'review'],
    ['trunk', [], 'done', 'done'],
    ['production', [{ name: 'production', branch: 'production' }], 'done', 'done'],
  ] as const)('ship-to %s resolves close action and state', (level, rungs, action, state) => {
    const d = database()
    publishShipToFixture(d)
    d.query('UPDATE project SET settings=? WHERE name=?').run(
      JSON.stringify({
        tracker: { protocol: 'hub' },
        release: { rungs, mergeMethod: 'squash', requiredChecks: [] },
        docs: { protocol: 'orch-docs' },
      }),
      'fixture',
    )
    const autonomy = shipToAutonomy(level)
    const composed = composeWorkflow('ship-to-fixture', 'fixture', undefined, {}, d, {}, autonomy)
    const served = getWorkflowStep(
      'ship-to-fixture',
      'fixture',
      'ship-to-fixture',
      {},
      d,
      {},
      autonomy,
    )

    expect(composed.facts.shipTo).toMatchObject({
      closeAction: action,
      closeFloor: 'tracker-transition',
      closeState: state,
    })
    expect(composed.steps[0]!.floor).toEqual(['tracker-transition'])
    expect(composed.steps[0]!.expectedStatus).toBe(state)
    expect(served.facts.shipTo).toMatchObject({
      closeAction: action,
      closeFloor: 'tracker-transition',
      closeState: state,
    })
    expect(served.floor).toEqual(['tracker-transition'])
    expect(served.expectedStatus).toBe(state)
  })

  test('a project with a remaining rung and no review state composes and asks', () => {
    const d = database()
    publishShipToFixture(d)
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
    const autonomy = shipToAutonomy('trunk')
    const composed = composeWorkflow('ship-to-fixture', 'fixture', undefined, {}, d, {}, autonomy)
    const served = getWorkflowStep(
      'ship-to-fixture',
      'fixture',
      'ship-to-fixture',
      {},
      d,
      {},
      autonomy,
    )

    expect(composed.facts.shipTo).toMatchObject({
      closeAction: 'ask',
      closeFloor: 'ruling',
      closeState: 'none',
    })
    expect(composed.steps[0]!.floor).toEqual(['ruling'])
    expect(composed.steps[0]!.expectedStatus).toBe('none')
    expect(served.facts.shipTo).toMatchObject({
      closeAction: 'ask',
      closeFloor: 'ruling',
      closeState: 'none',
    })
    expect(served.floor).toEqual(['ruling'])
    expect(served.expectedStatus).toBe('none')
  })

  test('on-demand rungs do not affect ship-to reach, remaining, or closure', () => {
    const d = database()
    publishShipToFixture(d, ['tracker', 'release', 'ship-to'])
    d.query('UPDATE project SET settings=? WHERE name=?').run(
      JSON.stringify({
        tracker: { protocol: 'hub' },
        release: {
          ...releaseFixture,
          rungs: [{ name: 'hosted', branch: 'main', onDemand: true }],
        },
        docs: { protocol: 'orch-docs' },
      }),
      'fixture',
    )

    const facts = composeWorkflow(
      'ship-to-fixture',
      'fixture',
      undefined,
      {},
      d,
      {},
      shipToAutonomy('trunk'),
    ).facts

    expect(facts.shipTo).toMatchObject({ reach: [], remaining: [], closeAction: 'done' })
    expect(facts.release?.rungs).toEqual([{ name: 'hosted', branch: 'main', onDemand: true }])
  })

  test('only ordinary rungs remain at ship-to trunk', () => {
    const d = database()
    publishShipToFixture(d, ['tracker', 'release', 'ship-to'])
    d.query('UPDATE project SET settings=? WHERE name=?').run(
      JSON.stringify({
        tracker: { protocol: 'hub' },
        release: {
          ...releaseFixture,
          rungs: [
            { name: 'production', branch: 'production' },
            { name: 'hosted', branch: 'main', onDemand: true },
          ],
        },
        docs: { protocol: 'orch-docs' },
      }),
      'fixture',
    )

    const facts = composeWorkflow(
      'ship-to-fixture',
      'fixture',
      undefined,
      {},
      d,
      {},
      shipToAutonomy('trunk'),
    ).facts

    expect(facts.shipTo).toMatchObject({
      reach: [],
      remaining: ['production'],
      closeAction: 'review',
    })
    expect(facts.release?.rungs).toEqual([
      { name: 'production', branch: 'production' },
      { name: 'hosted', branch: 'main', onDemand: true },
    ])
  })

  test.each(['trunk', 'production'] as const)(
    'an on-demand rung cannot be the ship-to depth at %s',
    (level) => {
      const d = database()
      publishShipToFixture(d, ['release', 'ship-to'])
      d.query('UPDATE project SET settings=? WHERE name=?').run(
        JSON.stringify({
          release: {
            ...releaseFixture,
            rungs: [{ name: 'hosted', branch: 'main', onDemand: true }],
          },
          docs: { protocol: 'orch-docs' },
        }),
        'fixture',
      )

      expect(() =>
        composeWorkflow(
          'ship-to-fixture',
          'fixture',
          undefined,
          { depth: 'hosted' },
          d,
          {},
          shipToAutonomy(level),
        ),
      ).toThrow(
        `ship-to depth "hosted" names a rung released on demand with ${PLATFORM_SLUG} release run fixture --rung hosted and cannot be a ship-to depth`,
      )
    },
  )

  test('a remaining rung closes to the configured in-review state', () => {
    const d = database()
    publishShipToFixture(d)
    d.query('UPDATE project SET settings=? WHERE name=?').run(
      JSON.stringify({
        tracker: {
          protocol: 'workspace-mcp',
          states: { waiting: 'review', reviewing: 'review', completed: 'done' },
          writeStates: { done: 'completed' },
          reviewStages: { waiting: 'waiting', active: 'reviewing' },
        },
        release: releaseFixture,
        docs: { protocol: 'orch-docs' },
      }),
      'fixture',
    )

    const composed = composeWorkflow(
      'ship-to-fixture',
      'fixture',
      undefined,
      {},
      d,
      {},
      shipToAutonomy('trunk'),
    )
    expect(composed.facts.shipTo).toMatchObject({
      closeAction: 'review',
      closeState: 'reviewing',
    })
  })

  test('a placeholder floor resolving to a non-kind refuses workflow promotion', () => {
    const d = database()
    expect(() => publishShipToFixture(d, ['tracker', 'ship-to'], '{{shipTo.closeState}}')).toThrow(
      'project fixture, workflow ship-to-fixture, mode default, step ship-to-fixture, field floor, placeholder shipTo.closeState',
    )
  })

  test('a close action of done refuses a tracker with no done state', () => {
    const d = database()
    publishShipToFixture(d)
    d.query('UPDATE project SET settings=? WHERE name=?').run(
      JSON.stringify({
        tracker: { protocol: 'workspace-mcp', states: { checking: 'review' } },
        release: { ...releaseFixture, rungs: [] },
        docs: { protocol: 'orch-docs' },
      }),
      'fixture',
    )
    const autonomy = shipToAutonomy('trunk')
    const expected = `project fixture tracker is missing workflow state "done"; set it with: ${PLATFORM_SLUG} project set fixture --settings`

    expect(() =>
      composeWorkflow('ship-to-fixture', 'fixture', undefined, {}, d, {}, autonomy),
    ).toThrow(expected)
    expect(() =>
      getWorkflowStep('ship-to-fixture', 'fixture', 'ship-to-fixture', {}, d, {}, autonomy),
    ).toThrow(expected)
  })

  test('a project without release settings composes a step needing ship-to', () => {
    const d = database()
    publishShipToFixture(d, ['ship-to'])

    expect(
      composeWorkflow('ship-to-fixture', 'fixture', undefined, {}, d, {}, shipToAutonomy('trunk'))
        .facts.shipTo,
    ).toEqual({
      level: 'trunk',
      scope: 'session',
      mayMerge: 'yes',
      reach: [],
      remaining: [],
      skipped: [],
      depthFlag: '',
      reachText: 'none',
      remainingText: 'none',
      skippedText: 'none',
    })
  })

  test('compose and step fetch refuse ship-to facts when the hosted level is incomplete', () => {
    const d = database()
    publishShipToFixture(d, ['ship-to'])
    const autonomy = {
      ...shipToAutonomy('trunk'),
      shipTo: {
        value: 'trunk' as const,
        scope: 'built-in',
        complete: false,
        unavailableReason: 'record service offline',
      },
    }
    const expected = `hosted autonomy settings could not be read: record service offline; retry when the hosted record is reachable, or set the level for this machine with ${PLATFORM_SLUG} config set --machine autonomy.ship-to <level>`

    expect(() =>
      composeWorkflow('ship-to-fixture', 'fixture', undefined, {}, d, {}, autonomy),
    ).toThrow(expected)
    expect(() =>
      getWorkflowStep('ship-to-fixture', 'fixture', 'ship-to-fixture', {}, d, {}, autonomy),
    ).toThrow(expected)
  })
})
