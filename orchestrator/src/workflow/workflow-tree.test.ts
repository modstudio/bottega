import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { testDatabaseFixture } from '../database/test-database.fixture.ts'
import { decideConditionalAdvance } from './workflow-cursor-transition.ts'
import { renderWorkflowComposition, renderWorkflowStep } from './workflow-render.ts'
import { expandWorkflowModeSteps } from './workflow-step-sequences.ts'
import { seedCurrentWorkflowTreeFixture } from './workflow-store.fixture.ts'
import type { WorkflowTreeHistory, WorkflowTreeStore } from './workflow-tree.ts'
import { normalizeWorkflowYaml, parseWorkflowTree, planWorkflowHydration } from './workflow-tree.ts'
import { collectWorkflowTree } from './workflow-tree-files.ts'
import { decideWorkflowHydration } from './workflow-tree-hydration.ts'
import { composeWorkflow, getWorkflowStep } from './workflows.ts'

const repositoryRoot = fileURLToPath(new URL('../../..', import.meta.url)).replace(/\/$/, '')

const store: WorkflowTreeStore = {
  sequences: [{ slug: 'quality', title: 'Quality', steps: ['verify'] }],
  steps: [
    {
      slug: 'verify',
      title: 'Verify',
      stage: 'implement',
      lifecycle: 'plan',
      step: 'research',
      floor: ['command-exit'],
      outcomes: ['passed', 'failed'],
      rulingOutcomes: ['failed'],
      outcomeFloors: { passed: ['recorded-artifact'] },
      reenter: { to: 'prepare', outcome: 'failed' },
      jobs: [],
      actions: [],
      autonomy: 'auto',
      needs: ['docs'],
      body: 'Run the gate.',
    },
  ],
  workflows: [
    {
      slug: 'flow',
      definition: {
        title: 'Ship',
        description: 'Ship the change.',
        defaultPreset: 'autonomous',
        arguments: [
          { name: 'key', required: true, description: 'Task key.' },
          { name: 'branch', required: false, description: 'Existing branch.' },
        ],
        modes: [
          {
            slug: 'default',
            title: 'Ship',
            default: true,
            requires: ['branch'],
            steps: [
              { sequence: 'quality', omit: ['verify'] },
              {
                step: 'verify',
                when: { step: 'prepare', outcome: ['ready'] },
                endsAt: { passed: 'closing' },
              },
            ],
          },
        ],
      },
    },
  ],
}

describe('normalizeWorkflowYaml', () => {
  test.each([
    ['two-line empty array', 'needs: \n  []', 'needs: []'],
    ['one-line empty array', 'needs: []', 'needs: []'],
    ['two-line empty array under another key', 'arguments: \n  []', 'arguments: []'],
  ])('%s has one stable spelling', (_label, yaml, expected) => {
    expect(normalizeWorkflowYaml(yaml)).toBe(expected)
  })

  test('jobs and actions use stable flow lists', () => {
    expect(
      normalizeWorkflowYaml('jobs:\n  - implement\n  - review-lens\nactions:\n  - pr-create\n'),
    ).toBe('jobs: [implement, review-lens]\nactions: [pr-create]\n')
  })
})

describe('planWorkflowHydration', () => {
  test('writes every production row into an empty tree and the resulting tree is stable', () => {
    const first = planWorkflowHydration({ store, tree: [] })
    expect(first.writes.map(({ path }) => path)).toEqual([
      '.agents/workflow-sequences/quality.md',
      '.agents/workflow-steps/verify.md',
      '.agents/workflows/flow.md',
    ])
    expect(planWorkflowHydration({ store, tree: first.writes })).toEqual({
      writes: [],
      deletes: [],
    })
    expect(parseWorkflowTree(first.writes)).toEqual(store)
    const renderedStep = first.writes.find(
      ({ path }) => path === '.agents/workflow-steps/verify.md',
    )!.body
    expect(renderedStep).toContain('lifecycle: plan')
    expect(renderedStep).toContain('step: research')
    expect(parseWorkflowTree(first.writes).steps[0]).toMatchObject({
      lifecycle: 'plan',
      step: 'research',
    })
  })

  test('deletes a tree file whose slug is absent from production', () => {
    expect(
      planWorkflowHydration({
        store,
        tree: [{ path: '.agents/workflow-steps/obsolete.md', body: 'old' }],
      }).deletes,
    ).toEqual(['.agents/workflow-steps/obsolete.md'])
  })

  test('protects drift in a changed sequence file as unimported', () => {
    const rendered = planWorkflowHydration({ store, tree: [] }).writes
    const changed = rendered.map((file) =>
      file.path === '.agents/workflow-sequences/quality.md'
        ? { ...file, body: file.body.replace('title: Quality', 'title: Changed') }
        : file,
    )
    const history: WorkflowTreeHistory = {
      steps: new Map(),
      sequences: new Map(),
      workflows: new Map(),
    }
    expect(
      decideWorkflowHydration({ production: store, draft: store, history, tree: changed }),
    ).toMatchObject({
      plan: { writes: [], deletes: [] },
      protected: ['.agents/workflow-sequences/quality.md'],
    })
  })

  test('README.md in steps is neither parsed nor deleted and is refused at collection', () => {
    const tree = [{ path: '.agents/workflow-steps/README.md', body: 'notes\n' }]
    expect(parseWorkflowTree(tree)).toEqual({ steps: [], sequences: [], workflows: [] })
    expect(planWorkflowHydration({ store, tree }).deletes).toEqual([])
    const root = mkdtempSync(join(tmpdir(), 'orch-workflow-tree-readme-'))
    try {
      mkdirSync(join(root, '.agents', 'workflow-steps'), { recursive: true })
      writeFileSync(join(root, '.agents', 'workflow-steps', 'README.md'), 'notes\n')
      expect(() => collectWorkflowTree(root)).toThrow(
        `refusing ${join(root, '.agents', 'workflow-steps', 'README.md')}: not a workflow tree file`,
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('tracked design routing and signoff', () => {
  const tracked = parseWorkflowTree(collectWorkflowTree(repositoryRoot))
  const planTask = tracked.workflows.find(({ slug }) => slug === 'plan-task')!.definition
  const fixDefect = tracked.workflows.find(({ slug }) => slug === 'fix-defect')!.definition
  const designSignoff = tracked.steps.find(({ slug }) => slug === 'design-signoff')!
  const suggestCollaborators = tracked.steps.find(({ slug }) => slug === 'suggest-collaborators')!

  test('tracked landing steps declare their actions and every step declares jobs', () => {
    expect(tracked.steps.every((step) => Array.isArray(step.jobs))).toBe(true)
    expect(tracked.steps.find(({ slug }) => slug === 'open-pr')?.actions).toEqual(['pr-create'])
    expect(tracked.steps.find(({ slug }) => slug === 'merge-pr')?.actions).toEqual(['pr-merge'])
  })

  test('operator revision reenters design', () => {
    expect(designSignoff.outcomes).toEqual(['approved', 'revise'])
    expect(designSignoff.reenter).toEqual({ to: 'design', outcome: 'revise' })
  })

  test('plan-task offers the project-gated collaborator suggestion at each planning point', () => {
    expect(suggestCollaborators).toMatchObject({
      title: 'Suggest who to involve',
      stage: 'plan',
      floor: ['recorded-artifact'],
      jobs: [],
      autonomy: 'auto',
      needs: ['screen-users'],
      projectDefault: 'off',
    })
    expect(suggestCollaborators.body).toContain('{{screen-users.server}}')
    expect(suggestCollaborators.body).toContain('{{screen-users.tool}}')

    const modeSteps = (mode: string) =>
      expandWorkflowModeSteps(
        planTask.modes.find(({ slug }) => slug === mode)!.steps,
        tracked.sequences,
      ).map(({ slug }) => slug)
    const feature = modeSteps('feature')
    const fix = modeSteps('fix')
    const requirements = modeSteps('requirements')
    expect(feature.slice(feature.indexOf('discover'), feature.indexOf('research') + 1)).toEqual([
      'discover',
      'suggest-collaborators',
      'research',
    ])
    expect(fix.slice(fix.indexOf('research'), fix.indexOf('recurrence') + 1)).toEqual([
      'research',
      'suggest-collaborators',
      'recurrence',
    ])
    expect(requirements.slice(requirements.indexOf('discover'))).toEqual([
      'discover',
      'suggest-collaborators',
      'write',
    ])
  })

  test('the feature mode requires operator signoff for schema or names', () => {
    const mode = planTask.modes.find((candidate) => candidate.slug === 'feature')!
    const steps = expandWorkflowModeSteps(mode.steps, tracked.sequences)
    const designOrdinal = steps.findIndex((step) => step.slug === 'design')
    const signoffOrdinal = steps.findIndex((step) => step.slug === 'design-signoff')
    const decomposeOrdinal = steps.findIndex((step) => step.slug === 'decompose')

    expect(steps.findIndex((step) => step.slug === 'prior-art')).toBeLessThan(designOrdinal)
    expect(decideConditionalAdvance(steps, [], designOrdinal, 'schema-or-names').ordinal).toBe(
      signoffOrdinal,
    )
    expect(decideConditionalAdvance(steps, [], designOrdinal, 'neither').ordinal).toBe(
      decomposeOrdinal,
    )
    expect(designSignoff.operatorRuling).toBe(true)
  })

  test('the plan-task fix mode routes a surface through prior art, design, and signoff', () => {
    const mode = planTask.modes.find((candidate) => candidate.slug === 'fix')!
    const steps = expandWorkflowModeSteps(mode.steps, tracked.sequences)
    const recurrenceOrdinal = steps.findIndex((step) => step.slug === 'recurrence')
    const designOrdinal = steps.findIndex((step) => step.slug === 'design')
    const priorArtOrdinal = steps.findIndex((step) => step.slug === 'prior-art')
    const signoffOrdinal = steps.findIndex((step) => step.slug === 'design-signoff')

    const surfaceTrail = [{ slug: 'research', outcome: 'schema-or-names' }]
    expect(
      decideConditionalAdvance(steps, surfaceTrail, recurrenceOrdinal, 'new-symptom').ordinal,
    ).toBe(priorArtOrdinal)
    expect(
      decideConditionalAdvance(
        steps,
        [...surfaceTrail, { slug: 'recurrence', outcome: 'new-symptom' }],
        designOrdinal,
        'schema-or-names',
      ).ordinal,
    ).toBe(signoffOrdinal)

    const recurrenceTrail = [{ slug: 'research', outcome: 'neither' }]
    expect(
      decideConditionalAdvance(steps, recurrenceTrail, recurrenceOrdinal, 'original-fix-wrong')
        .ordinal,
    ).toBe(priorArtOrdinal)
    const recurrenceClosedTrail = [
      ...recurrenceTrail,
      { slug: 'recurrence', outcome: 'original-fix-wrong' },
    ]
    expect(
      decideConditionalAdvance(steps, recurrenceClosedTrail, priorArtOrdinal, undefined).ordinal,
    ).toBe(designOrdinal)
    expect(
      decideConditionalAdvance(steps, recurrenceClosedTrail, designOrdinal, 'neither').ordinal,
    ).toBe(signoffOrdinal)
  })

  test('the plan-task fix mode skips design work for a new symptom without a surface', () => {
    const mode = planTask.modes.find((candidate) => candidate.slug === 'fix')!
    const steps = expandWorkflowModeSteps(mode.steps, tracked.sequences)
    const recurrenceOrdinal = steps.findIndex((step) => step.slug === 'recurrence')

    expect(
      decideConditionalAdvance(
        steps,
        [{ slug: 'research', outcome: 'neither' }],
        recurrenceOrdinal,
        'new-symptom',
      ),
    ).toMatchObject({
      ordinal: steps.findIndex((step) => step.slug === 'decompose'),
      skipped: [
        { step: { slug: 'prior-art' } },
        { step: { slug: 'design' } },
        { step: { slug: 'design-signoff' } },
      ],
    })
  })

  test.each(['single', 'cohort'])(
    'fix-defect %s preserves the current path for neither and signs off a surface',
    (slug) => {
      const mode = fixDefect.modes.find((candidate) => candidate.slug === slug)!
      const steps = expandWorkflowModeSteps(mode.steps, tracked.sequences)
      const diagnoseOrdinal = steps.findIndex((step) => step.slug === 'diagnose')
      const designOrdinal = steps.findIndex((step) => step.slug === 'design')
      const signoffOrdinal = steps.findIndex((step) => step.slug === 'design-signoff')
      const measureOrdinal = steps.findIndex((step) => step.slug === 'measure-class')

      expect(decideConditionalAdvance(steps, [], diagnoseOrdinal, 'neither')).toMatchObject({
        ordinal: measureOrdinal,
        skipped: [{ step: { slug: 'design' } }, { step: { slug: 'design-signoff' } }],
      })
      expect(decideConditionalAdvance(steps, [], diagnoseOrdinal, 'schema-or-names').ordinal).toBe(
        designOrdinal,
      )
      expect(
        decideConditionalAdvance(
          steps,
          [{ slug: 'diagnose', outcome: 'schema-or-names' }],
          designOrdinal,
          'schema-or-names',
        ).ordinal,
      ).toBe(signoffOrdinal)
      expect(designSignoff.operatorRuling).toBe(true)
    },
  )
})

test('projectDefault survives a tree render and parse', () => {
  const store: WorkflowTreeStore = {
    steps: [
      {
        slug: 'loop',
        title: 'Loop in',
        stage: 'plan',
        floor: ['ruling'],
        jobs: [],
        actions: [],
        autonomy: 'auto',
        needs: ['screen-users'],
        projectDefault: 'off',
        body: 'Ask them.',
      },
    ],
    sequences: [],
    workflows: [],
  }
  const { writes } = planWorkflowHydration({ store, tree: [] })

  expect(writes[0]!.body).toContain('projectDefault: "off"')
  expect(parseWorkflowTree(writes).steps).toEqual(store.steps)
})

describe('tracked ship-task flag check', () => {
  const database = testDatabaseFixture((d) => {
    seedCurrentWorkflowTreeFixture(d, ['ship-task'], 'flag check fixture')
    d.query("UPDATE project SET settings=json_patch(settings,?) WHERE name='fixture'").run(
      JSON.stringify({
        trunk: 'main',
        gate: 'bun run check',
        release: { rungs: [], mergeMethod: 'squash', requiredChecks: [] },
      }),
    )
  })
  const args = { key: 'DEV-3065', branch: 'DEV-3065-work', worktree: '/tmp/work' }

  test.each(['full', 'merge'])('%s renders the enabled check before review', (mode) => {
    const d = database()
    try {
      d.query("UPDATE project SET settings=json_patch(settings,?) WHERE name='fixture'").run(
        JSON.stringify({
          steps: { 'flag-check': 'on' },
          screenUsers: { server: 'screen-server', tool: 'screen-users-tool' },
        }),
      )
      const composed = composeWorkflow('ship-task', 'fixture', mode, args, d)
      const slugs = composed.steps.map(({ slug }) => slug)
      expect(slugs.slice(slugs.indexOf('scope'), slugs.indexOf('review-lenses') + 1)).toEqual([
        'scope',
        'flag-check',
        'review-lenses',
      ])
      expect(renderWorkflowComposition(composed)).toContain(
        'flag-check — Check used screens are flagged',
      )
      const step = getWorkflowStep('ship-task', 'fixture', 'flag-check', args, d, { mode })
      expect(step).toMatchObject({
        stage: 'review',
        lifecycle: 'review',
        floor: ['recorded-artifact'],
        needs: ['screen-users'],
        projectDefault: 'off',
      })
      const rendered = renderWorkflowStep(step)
      expect(rendered).toContain('`screen-users-tool` on the `screen-server` MCP server')
      expect(rendered).not.toContain('{{screen-users.')
    } finally {
      d.close()
    }
  })

  test.each(['full', 'merge'])('%s leaves the check out by default', (mode) => {
    const d = database()
    try {
      const composed = composeWorkflow('ship-task', 'fixture', mode, args, d)
      expect(composed.steps.map(({ slug }) => slug)).not.toContain('flag-check')
      expect(renderWorkflowComposition(composed)).not.toMatch(/\d+\. flag-check —/)
      expect(() =>
        getWorkflowStep('ship-task', 'fixture', 'flag-check', args, d, { mode }),
      ).toThrow('off for this project')
    } finally {
      d.close()
    }
  })
})
