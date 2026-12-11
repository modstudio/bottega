import { expect, test } from 'bun:test'
import { docRefusalSubject } from './doc-refusal-subject.ts'

test('a doc refusal subject joins scope, subject and slug, with an underscore for no subject', () => {
  expect(docRefusalSubject({ scope: 'project', subject: 'workshop', slug: 'a' })).toEqual({
    kind: 'doc',
    id: 'project/workshop/a',
  })
  expect(docRefusalSubject({ scope: 'global', slug: 'a' }).id).toBe('global/_/a')
  expect(docRefusalSubject({ scope: 'global', subject: null, slug: 'a' }).id).toBe('global/_/a')
})
