import { expect, test } from 'bun:test'
import { staticCheckNames, staticPartCheckNames } from './static-check-parts.ts'

test('static parts select every check exactly once', () => {
  const planned = staticCheckNames()
  const selected = [
    ...staticPartCheckNames('types'),
    ...staticPartCheckNames('structure'),
    ...staticPartCheckNames('rest'),
  ]
  expect(selected.sort()).toEqual([...new Set(planned)].sort())
  expect(staticPartCheckNames('rest')).toContain('dependency audit')
})
