import { describe, expect, test } from 'bun:test'
import {
  type CursorValue,
  cursorOwnerAfter,
  cursorOwnerReplacingVerbs,
  cursorOwnerVerbs,
  decideConditionalAdvance,
  decideCursorStart,
  decideCursorTransition,
  decideStepOutcome,
  stepPass,
} from './workflow-cursor-transition.ts'

const cursor = (ordinal: number, stepSlug: string, state: CursorValue['state'] = 'running') => ({
  ordinal,
  stepSlug,
  state,
})

describe('workflow cursor transition', () => {
  test('only owning verbs replace a stored cursor owner', () => {
    for (const verb of cursorOwnerVerbs) {
      expect(String(cursorOwnerAfter(verb, null, 'caller'))).toBe('caller')
      expect(String(cursorOwnerAfter(verb, 'caller', 'caller'))).toBe('caller')
      expect(String(cursorOwnerAfter(verb, 'owner', 'caller'))).toBe(
        cursorOwnerReplacingVerbs.has(verb) ? 'caller' : 'owner',
      )
    }
  })

  test('requires, validates, and refuses undeclared close outcomes', () => {
    expect(decideStepOutcome('choose', ['yes', 'no'], undefined)).toEqual({
      action: 'refuse',
      message: 'step "choose" requires --outcome <slug>; allowed values: yes, no',
    })
    expect(decideStepOutcome('choose', ['yes', 'no'], 'maybe')).toMatchObject({
      action: 'refuse',
    })
    expect(decideStepOutcome('choose', ['yes', 'no'], 'yes')).toEqual({ action: 'allow' })
    expect(decideStepOutcome('plain', undefined, 'yes')).toMatchObject({ action: 'refuse' })
  })

  test('skips an unmet conditional chain and stops at the next eligible step', () => {
    const steps = [
      { slug: 'choose' },
      { slug: 'one', when: { step: 'choose', outcome: ['yes'] } },
      { slug: 'two', when: { step: 'choose', outcome: ['yes'] } },
      { slug: 'finish' },
    ] satisfies [unknown, ...unknown[]]
    expect(decideConditionalAdvance(steps, [], 0, 'no')).toEqual({
      ordinal: 3,
      skipped: [
        { ordinal: 1, step: steps[1], reason: steps[1].when },
        { ordinal: 2, step: steps[2], reason: steps[2].when },
      ],
      requireRuling: false,
    })
    expect(decideConditionalAdvance(steps.slice(0, 2), [], 0, 'no')).toEqual({
      ordinal: null,
      skipped: [{ ordinal: 1, step: steps[1], reason: steps[1].when }],
      requireRuling: false,
    })

    const skippedDependency = [
      { slug: 'choose' },
      { slug: 'one', when: { step: 'choose', outcome: ['yes'] } },
      { slug: 'two', when: { step: 'one', outcome: ['done'] } },
      { slug: 'finish' },
    ] satisfies [unknown, ...unknown[]]
    expect(decideConditionalAdvance(skippedDependency, [], 0, 'no')).toEqual({
      ordinal: 3,
      skipped: [
        { ordinal: 1, step: skippedDependency[1], reason: skippedDependency[1].when },
        { ordinal: 2, step: skippedDependency[2], reason: skippedDependency[2].when },
      ],
      requireRuling: false,
    })
  })

  test('an any-of condition runs on its second match and skips when none match', () => {
    const conditional = {
      slug: 'conditional',
      when: [
        { step: 'first', outcome: ['yes'] },
        { step: 'second', outcome: ['yes'] },
      ],
    }
    const steps = [{ slug: 'first' }, { slug: 'second' }, conditional, { slug: 'finish' }]
    expect(
      decideConditionalAdvance(
        steps,
        [
          { slug: 'first', outcome: 'no' },
          { slug: 'second', outcome: 'yes' },
        ],
        1,
        'yes',
      ),
    ).toMatchObject({ ordinal: 2, skipped: [] })
    expect(
      decideConditionalAdvance(
        steps,
        [
          { slug: 'first', outcome: 'no' },
          { slug: 'second', outcome: 'no' },
        ],
        1,
        'no',
      ),
    ).toMatchObject({
      ordinal: 3,
      skipped: [{ ordinal: 2, step: conditional, reason: conditional.when }],
    })
  })

  test('the first re-entry moves back and records pass 2', () => {
    const steps = [
      { slug: 'start' },
      { slug: 'apply', reenter: { to: 'start', outcome: 'changed' } },
    ]
    expect(decideConditionalAdvance(steps, [], 1, 'changed')).toEqual({
      ordinal: 0,
      skipped: [],
      reentered: { to: 'start', pass: 2 },
      requireRuling: false,
    })
  })

  test('a second re-entry requires a ruling and a non-re-entering outcome advances', () => {
    const steps = [
      { slug: 'start' },
      { slug: 'apply', reenter: { to: 'start', outcome: 'changed' } },
      { slug: 'finish' },
    ]
    const trail = [{ slug: 'apply', outcome: 'changed', reentered: { to: 'start', pass: 2 } }]
    expect(decideConditionalAdvance(steps, trail, 1, 'changed')).toEqual({
      ordinal: 0,
      skipped: [],
      reentered: { to: 'start', pass: 3 },
      requireRuling: true,
    })
    expect(decideConditionalAdvance(steps, trail, 1, 'clean')).toEqual({
      ordinal: 2,
      skipped: [],
      requireRuling: false,
    })
  })

  test('a return preserves the earlier re-entry when deciding the next pass and ruling', () => {
    const steps = [
      { slug: 'start' },
      { slug: 'apply', reenter: { to: 'start', outcome: 'changed' } },
    ]
    const effectiveTrail = [{ slug: 'start', outcome: 'done' }]
    const history = [
      { slug: 'apply', outcome: 'changed', reentered: { to: 'start', pass: 2 } },
      ...effectiveTrail,
    ]
    expect(decideConditionalAdvance(steps, effectiveTrail, 1, 'changed', history)).toEqual({
      ordinal: 0,
      skipped: [],
      reentered: { to: 'start', pass: 3 },
      requireRuling: true,
    })
  })

  test('pass counts re-entries whose target is at or before the served step', () => {
    const steps = [{ slug: 'start' }, { slug: 'apply' }, { slug: 'finish' }]
    const trail = [{ slug: 'apply', reentered: { to: 'start', pass: 2 } }]
    expect(stepPass(trail, steps, 0)).toBe(2)
    expect(stepPass([], steps, 0)).toBe(1)
  })
  test('retires terminal cursors before starting and reuses active cursors', () => {
    expect(decideCursorStart(null)).toBe('insert')
    expect(decideCursorStart('running')).toBe('reuse')
    expect(decideCursorStart('awaiting-ruling')).toBe('reuse')
    expect(decideCursorStart('done')).toBe('retire')
    expect(decideCursorStart('abandoned')).toBe('retire')
  })

  test('serves the current and earlier steps without allowing a skip', () => {
    expect(
      decideCursorTransition(cursor(2, 'two'), {
        kind: 'serve',
        ordinal: 2,
        slug: 'two',
      }),
    ).toMatchObject({ action: 'serve', move: false })
    expect(
      decideCursorTransition(cursor(2, 'two'), {
        kind: 'serve',
        ordinal: 1,
        slug: 'one',
      }),
    ).toMatchObject({ action: 'serve', move: false })
    expect(
      decideCursorTransition(cursor(2, 'two'), {
        kind: 'serve',
        ordinal: 4,
        slug: 'four',
      }),
    ).toEqual({ action: 'refuse', reason: 'ahead' })
  })

  test('refuses the step immediately ahead of the cursor', () => {
    expect(
      decideCursorTransition(cursor(2, 'two'), {
        kind: 'serve',
        ordinal: 3,
        slug: 'three',
      }),
    ).toEqual({ action: 'refuse', reason: 'ahead' })
  })

  test('requires compose before a later step but permits step one', () => {
    expect(
      decideCursorTransition(null, {
        kind: 'serve',
        ordinal: 0,
        slug: 'one',
      }).action,
    ).toBe('serve')
    expect(
      decideCursorTransition(null, {
        kind: 'serve',
        ordinal: 1,
        slug: 'two',
      }),
    ).toEqual({ action: 'refuse', reason: 'compose-first' })
  })

  test('finishes the last step, refuses terminal cursors, and advances from awaiting-ruling', () => {
    expect(
      decideCursorTransition(cursor(2, 'three'), { kind: 'next', total: 3, nextSlug: null }),
    ).toEqual({ action: 'finish' })
    expect(
      decideCursorTransition(cursor(2, 'three', 'done'), {
        kind: 'next',
        total: 3,
        nextSlug: null,
      }),
    ).toEqual({ action: 'refuse', reason: 'state' })
    expect(
      decideCursorTransition(cursor(1, 'two', 'abandoned'), {
        kind: 'serve',
        ordinal: 1,
        slug: 'two',
      }),
    ).toEqual({ action: 'refuse', reason: 'state' })
    expect(
      decideCursorTransition(cursor(1, 'two', 'abandoned'), {
        kind: 'next',
        total: 3,
        nextSlug: 'three',
      }),
    ).toEqual({ action: 'refuse', reason: 'state' })
    expect(
      decideCursorTransition(cursor(1, 'two', 'awaiting-ruling'), {
        kind: 'next',
        total: 3,
        nextSlug: 'three',
      }),
    ).toMatchObject({ action: 'serve', ordinal: 2, slug: 'three' })
  })
})
