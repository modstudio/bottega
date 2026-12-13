import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from './brand.ts'
import { refusal, renderRefusal, renderRefusalLine } from './refusal.ts'

describe('refusal rendering', () => {
  test('renders a condition without a remedy as the condition and its code', () => {
    expect(renderRefusal(refusal('module.stable-code', 'the condition'))).toBe(
      'the condition\nrefusal: module.stable-code',
    )
  })

  test('renders command remedies as argv', () => {
    expect(
      renderRefusal(
        refusal('module.stable-code', 'the condition', {
          kind: 'command',
          argv: [PLATFORM_SLUG, 'repair'],
        }),
      ),
    ).toBe(`the condition\nrefusal: module.stable-code\ncleared by: ${PLATFORM_SLUG} repair`)
  })

  test('renders edit remedies without interpreting their text', () => {
    expect(
      renderRefusal(
        refusal('module.stable-code', 'the condition', {
          kind: 'edit',
          text: 'change the setting',
        }),
      ),
    ).toBe('the condition\nrefusal: module.stable-code\ncleared by: change the setting')
  })

  test('renders several remedies on separate cleared-by lines', () => {
    expect(
      renderRefusal(
        refusal('module.stable-code', 'the condition', [
          { kind: 'edit', text: 'change the setting' },
          { kind: 'command', argv: [PLATFORM_SLUG, 'repair'] },
        ]),
      ),
    ).toBe(
      `the condition\nrefusal: module.stable-code\ncleared by: change the setting\ncleared by: ${PLATFORM_SLUG} repair`,
    )
  })

  test('includes a stable code in the value and between the condition and remedies', () => {
    const value = refusal('module.stable-code', 'the condition', {
      kind: 'edit',
      text: 'change the setting',
    })

    expect(value.code).toBe('module.stable-code')
    expect(renderRefusal(value)).toBe(
      'the condition\nrefusal: module.stable-code\ncleared by: change the setting',
    )
  })

  test('renders a coded refusal on one line joining every newline', () => {
    expect(
      renderRefusalLine(refusal('x.y', 'the condition', { kind: 'edit', text: 'fix it' })),
    ).toBe('the condition; refusal: x.y; cleared by: fix it')
  })
})
