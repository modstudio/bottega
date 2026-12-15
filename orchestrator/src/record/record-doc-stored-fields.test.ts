import { expect, test } from 'bun:test'
import { storedDocDelivery } from './record-doc-stored-fields.ts'

const machine = { scope: 'machine', subject: null, slug: 'preferences' }

test('omitted delivery keeps the stored value', () => {
  expect(storedDocDelivery(machine, { delivery: 'demand' })).toBe('demand')
})

test('explicit delivery wins over the stored value', () => {
  expect(storedDocDelivery({ ...machine, delivery: 'inject' }, { delivery: 'demand' })).toBe(
    'inject',
  )
})

test('new documents default delivery to inject', () => {
  expect(storedDocDelivery(machine)).toBe('inject')
})

test('new articles default delivery to demand', () => {
  expect(storedDocDelivery({ ...machine, kind: 'article' })).toBe('demand')
})

test('canon and settings delivery is derived instead of trusting the client', () => {
  expect(
    storedDocDelivery({
      scope: 'canon',
      subject: null,
      owner: '01990000-0000-7000-8000-000000000001',
      slug: 'AGENTS.md',
      delivery: 'demand',
    }),
  ).toBe('inject')
  expect(
    storedDocDelivery({
      scope: 'settings',
      subject: null,
      slug: 'settings.json',
      delivery: 'inject',
    }),
  ).toBe('demand')
})
