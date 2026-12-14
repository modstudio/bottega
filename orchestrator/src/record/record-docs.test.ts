import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { recordDocLintRefusal } from '../doc/doc-write-allowed.ts'
import { checkRecordCommands } from './record-doc-command-check.ts'
import { recordDocRevisionIdentityRefusal } from './record-doc-mapping.ts'

const doc = (body: string) => ({
  scope: 'machine',
  subject: null,
  slug: 'record-service',
  body,
  kind: 'working' as const,
  status: 'current' as const,
})

describe('record service doc lint', () => {
  test('refuses an invalid new document', () => {
    expect(recordDocLintRefusal(doc('This was called legacy.'))).toMatch(
      /working profile[\s\S]*doc\/history/,
    )
  })

  test('article profile permits numerals', () => {
    expect(recordDocLintRefusal({ ...doc('There are 2 prices.'), kind: 'article' })).toBeNull()
  })

  test('leaves shape guards out of hosted lint decisions', () => {
    const article = {
      ...doc('Current prose.'),
      scope: 'project',
      subject: PLATFORM_SLUG,
      kind: 'article' as const,
      form: null,
    }
    expect(recordDocLintRefusal(article)).toBeNull()
    expect(
      recordDocLintRefusal({
        ...article,
        body: Array.from({ length: 601 }, (_, index) => `word${index}`).join(' '),
        form: 'feature',
      }),
    ).toBeNull()
  })

  test('allows a clean append to a legacy document', () => {
    expect(
      recordDocLintRefusal(
        doc('This was formerly different.\n\nCurrent behavior is direct.'),
        doc('This was formerly different.'),
      ),
    ).toBeNull()
  })

  test('allows archived and superseded document content unchanged', () => {
    expect(
      recordDocLintRefusal({ ...doc('This was called legacy.'), status: 'archived' }),
    ).toBeNull()
    expect(
      recordDocLintRefusal({ ...doc('This was called legacy.'), status: 'superseded' }),
    ).toBeNull()
  })
})

const live = {
  scope: 'project',
  subject: PLATFORM_SLUG,
  owner: null,
  slug: 'manual',
}

test('record import and restore refuse revisions from another document identity', () => {
  expect(
    recordDocRevisionIdentityRefusal(live, { ...live, slug: 'old-slug' }, 'restore'),
  ).toBeNull()
  expect(
    recordDocRevisionIdentityRefusal(live, { ...live, subject: 'other' }, 'restore'),
  ).toContain('revision scope, subject, and owner must match')
  expect(
    recordDocRevisionIdentityRefusal(live, { ...live, owner: 'other-user' }, 'import'),
  ).toContain('refusing import')
})

test('hosted import refuses an unknown customer command and accepts a known one', () => {
  const imported = {
    body: `Run \`${PLATFORM_SLUG} task not-a-command\`.`,
    kind: 'article',
    form: 'feature',
    audiences: ['customer'],
  } as const
  expect(() =>
    checkRecordCommands(imported, 'global', imported.kind, imported.form, imported.audiences),
  ).toThrow(`${PLATFORM_SLUG} task not-a-command`)
  expect(() =>
    checkRecordCommands(
      { ...imported, body: `Run \`${PLATFORM_SLUG} task show DEV-1353\`.` },
      'global',
      imported.kind,
      imported.form,
      imported.audiences,
    ),
  ).not.toThrow()

  expect(() => checkRecordCommands(imported, 'machine', 'working', null, ['internal'])).toThrow(
    `refusing machine document write; unknown command mention`,
  )
})
