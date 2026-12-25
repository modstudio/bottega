import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { admitsDeclaredValue } from './workflow-declared-values.ts'
import {
  composedStepPlan,
  decideStepPlan,
  projectDefaultErrors,
  stepSettingProblems,
} from './workflow-step-plan.ts'

const catalogueSteps = [
  { slug: 'work', title: 'Work', needs: [] },
  { slug: 'extra', title: 'Extra', needs: [], projectDefault: 'on' as const },
  { slug: 'loop', title: 'Loop in', needs: ['screen-users'], projectDefault: 'off' as const },
]
const entries = catalogueSteps.map(({ slug }) => ({ slug }))
const decide = (input: Partial<Parameters<typeof decideStepPlan>[0]> = {}) =>
  decideStepPlan({ workflow: 'flow', mode: 'm', project: 'p', entries, catalogueSteps, ...input })
const slugs = (plan: ReturnType<typeof decide>) => plan.entries.map(({ slug }) => slug)

const admits = (value: unknown) => admitsDeclaredValue('projectDefault', value)

describe('decideStepPlan', () => {
  test('applies defaults and explicit differences', () => {
    expect(slugs(decide())).toEqual(['work', 'extra'])
    expect(slugs(decide({ settings: { loop: 'on', extra: 'off' } }))).toEqual(['work', 'loop'])
    expect(decide().offSteps).toEqual([
      { slug: 'loop', title: 'Loop in', status: 'off for this project' },
    ])
  })

  test('ignores and reports an override of a required or removed step', () => {
    const plan = decide({ settings: { work: 'off', gone: 'on' } })
    expect(slugs(plan)).toEqual(['work', 'extra'])
    expect(plan.notices).toEqual([
      'ignored project setting steps.work: the step is required',
      'ignored project setting steps.gone: there is no such step',
    ])
  })

  test('keeps recorded choices and reads the setting only for steps never recorded', () => {
    const settings = { loop: 'on' as const, extra: 'off' as const }
    expect(slugs(decide({ settings, recorded: { work: 'on', extra: 'on' } }))).toEqual([
      'work',
      'extra',
      'loop',
    ])
    expect(slugs(decide({ settings, recorded: null }))).toEqual(['work', 'extra', 'loop'])
  })

  test('runs a step that is now required although it was recorded off', () => {
    expect(slugs(decide({ recorded: { work: 'off', extra: 'on', loop: 'off' } }))).toEqual([
      'work',
      'extra',
    ])
  })

  test('refuses an enabled step whose condition depends on an off step', () => {
    const conditional = [
      { slug: 'work' },
      { slug: 'extra' },
      { slug: 'loop', when: { step: 'extra', outcome: ['yes'] } },
    ]
    expect(() => decide({ entries: conditional, settings: { extra: 'off', loop: 'on' } })).toThrow(
      'step "loop" depends on step "extra", which is off',
    )
    expect(slugs(decide({ entries: conditional, settings: { extra: 'off' } }))).toEqual(['work'])
  })

  test('refuses a mode with every step off', () => {
    expect(() => decide({ entries: [{ slug: 'loop' }] })).toThrow('every step off')
  })

  test('refuses a mode entry missing from the step catalogue with its remedy', () => {
    expect(() => decide({ entries: [{ slug: 'missing' }] })).toThrow(
      `step "missing" that is not in the step catalogue; add it with: ${PLATFORM_SLUG} workflow catalogue set`,
    )
  })

  test('records every step of a composition', () => {
    expect(composedStepPlan({ steps: [{ slug: 'work' }], offSteps: [{ slug: 'loop' }] })).toEqual({
      work: 'on',
      loop: 'off',
    })
  })
})

describe('step setting writes', () => {
  const problems = (
    steps: Record<string, 'on' | 'off'>,
    supplied: Record<string, unknown>,
    missing: string[] = [],
    factWritten = (need: string) => need === 'screen-users' && 'screenUsers' in supplied,
  ) =>
    stepSettingProblems({
      steps,
      supplied,
      catalogueSteps,
      missingFacts: () => missing,
      factWritten,
    })

  test('refuses an unknown slug, a required step off and a step missing its fact', () => {
    expect(problems({ gone: 'on' }, { steps: { gone: 'on' } })).toEqual([
      'steps.gone: there is no workflow step "gone"',
    ])
    expect(problems({ work: 'off' }, { steps: { work: 'off' } })).toEqual([
      'steps.work: the step is required and cannot be turned off',
    ])
    expect(problems({ loop: 'on' }, { steps: { loop: 'on' } }, ['screen-users'])).toEqual([
      'steps.loop: turning the step on needs the screen-users project fact',
    ])
  })

  test('judges a removed fact and leaves an orphaned override alone', () => {
    expect(problems({ loop: 'on' }, { screenUsers: null }, ['screen-users'])).toHaveLength(1)
    expect(problems({ gone: 'on', work: 'off' }, { gate: 'x' })).toEqual([])
  })

  test('takes which write touched a fact from its caller', () => {
    const supplied = { screenUsers: null }
    expect(problems({ loop: 'on' }, supplied, ['screen-users'], () => false)).toEqual([])
  })

  test('accepts only on or off as a catalogue default', () => {
    expect(projectDefaultErrors({ slug: 'loop', projectDefault: 'off' }, admits)).toEqual([])
    expect(projectDefaultErrors({ slug: 'loop', projectDefault: true }, admits)).toHaveLength(1)
  })
})
