import { describe, expect, test } from 'bun:test'
import { mergeClasses, variant } from './variant.ts'

describe('theme-aware class merging', () => {
  test.each([
    ['text-ui text-text-muted', 'text-ui text-text-muted'],
    ['text-ui text-status-text', 'text-ui text-status-text'],
    ['bg-surface-page border-border-default', 'bg-surface-page border-border-default'],
    ['shadow-raised border-border-default', 'shadow-raised border-border-default'],
  ])('merges %s', (classes, expected) => {
    expect(mergeClasses(classes)).toBe(expected)
  })

  test('caller classes override a custom theme size through the configured variant function', () => {
    const control = variant({ base: 'h-control-sm' })
    expect(control({ class: 'h-control-lg' })).toBe('h-control-lg')
  })
})
