import { describe, expect, test } from 'bun:test'
import { PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { CanonLintInput } from '../canon/canon-lint.ts'
import {
  DOC_SHAPE_REFUSALS,
  type DocReferenceProject,
  docLintProfile,
  introducedDocFindings,
  lintDoc,
  STALE_REFERENCE_RULES,
  summarizeDocLint,
} from './doc-lint.ts'
import { storedDocLintRefusal } from './doc-lint-adapter.ts'

const checkout = (paths: string[]): CanonLintInput => ({
  files: [],
  trackedPaths: paths,
  packageScripts: [],
  sourceTexts: paths.map((path) => ({ path, text: '' })),
})

const referenceProjects: DocReferenceProject[] = [
  {
    name: PLATFORM_NAME.toLowerCase(),
    stack: 'bun',
    checkout: checkout(['orchestrator/own.ts']),
  },
  { name: 'another-project', stack: 'other', checkout: checkout(['src/other.ts']) },
]

const doc = (body: string, extra: Partial<Parameters<typeof lintDoc>[0]> = {}) => ({
  scope: 'project',
  subject: PLATFORM_NAME.toLowerCase(),
  slug: 'guide',
  body,
  kind: 'working' as const,
  status: 'current' as const,
  form: 'rule' as const,
  summary: 'Written summary.',
  ...extra,
})

describe('stored document lint', () => {
  test('shape rules own their refusal code and condition builder in one table', () => {
    expect(Object.keys(DOC_SHAPE_REFUSALS)).toEqual(['doc/form-missing', 'doc/word-limit'])
  })

  test('project articles require a form while other scopes do not', () => {
    expect(lintDoc(doc('Current prose.', { kind: 'article', form: null }))).toContainEqual({
      line: 1,
      rule: 'doc/form-missing',
      level: 'error',
      message: 'project article has no form',
      remedy: 'set the article form',
    })
    expect(
      lintDoc(
        doc('Current prose.', { scope: 'global', subject: null, kind: 'article', form: null }),
      ),
    ).not.toContainEqual(expect.objectContaining({ rule: 'doc/form-missing' }))
  })

  test('a body over its form limit gets a stable finding', () => {
    const body = Array.from({ length: 601 }, (_, index) => `word${index}`).join(' ')
    expect(lintDoc(doc(body, { kind: 'article', form: 'feature' }))).toContainEqual({
      line: 1,
      rule: 'doc/word-limit',
      level: 'error',
      message: 'document body exceeds its form word limit',
      remedy: 'shorten the body to fit its form word limit',
      wordLimit: 600,
      wordCount: 601,
    })
  })

  test('the word-limit ratchet refuses new and grown violations but allows unchanged and shrunk ones', () => {
    const body = (words: number) =>
      Array.from({ length: words }, (_, index) => `word${index}`).join(' ')
    const current = doc(body(610), { kind: 'article', form: 'feature' })
    expect(storedDocLintRefusal(current, null)).toMatchObject({ code: 'doc.word-limit' })
    expect(storedDocLintRefusal(current, current)).toBeNull()
    expect(storedDocLintRefusal({ ...current, body: body(611) }, current)).toMatchObject({
      code: 'doc.word-limit',
    })
    expect(storedDocLintRefusal({ ...current, body: body(605) }, current)).toBeNull()
  })

  test('an article without a written summary gets a non-refusing warning', () => {
    expect(lintDoc(doc('Current prose.', { kind: 'article', summary: null }))).toContainEqual({
      line: 1,
      rule: 'doc/article-summary',
      level: 'warning',
      message: 'article has no written summary',
      remedy: `set one with ${PLATFORM_SLUG} doc set <slug> --summary`,
    })
  })

  test.each(['working', 'article'] as const)('%s warns for both used-to senses', (kind) => {
    for (const body of [
      'This field is used to compute the price.',
      'The page used to show totals.',
    ]) {
      expect(lintDoc(doc(body, { kind }))).toEqual([
        expect.objectContaining({ rule: 'doc/history', level: 'warning' }),
      ])
    }
  })

  test.each(['working', 'article'] as const)(
    '%s keeps certain history errors when the line also says used to',
    (kind) => {
      expect(lintDoc(doc('The page was called Totals and used to show prices.', { kind }))).toEqual(
        [
          expect.objectContaining({
            rule: 'doc/history',
            level: 'error',
            message: expect.stringContaining('was (?:called|named)'),
          }),
        ],
      )
    },
  )

  test.each(['working', 'article'] as const)(
    '%s reports one warning for two used-to occurrences on a line',
    (kind) => {
      expect(lintDoc(doc('It used to work and is used to compute totals.', { kind }))).toEqual([
        expect.objectContaining({ rule: 'doc/history', level: 'warning' }),
      ])
    },
  )

  test.each(['working', 'article'] as const)('%s warns for ambiguous history prose', (kind) => {
    for (const body of [
      'This is no longer required.',
      'This was previously optional.',
      'This was formerly optional.',
      'This has changed.',
      'That changed.',
      'It has changed.',
    ]) {
      expect(lintDoc(doc(body, { kind }))).toEqual([
        expect.objectContaining({ rule: 'doc/history', level: 'warning' }),
      ])
    }
  })

  test('article permits a numeral while working warns', () => {
    expect(lintDoc(doc('There are 2 prices.', { kind: 'article' }))).toEqual([])
    expect(lintDoc(doc('There are 2 prices.'))).toEqual([
      expect.objectContaining({ rule: 'doc/numeral', level: 'warning' }),
    ])
  })

  test('article keeps the date and banned-issue rules', () => {
    expect(lintDoc(doc('workaround applies on 2026-09-23.', { kind: 'article' }))).toEqual([
      expect.objectContaining({ rule: 'doc/date', level: 'error' }),
      expect.objectContaining({ rule: 'doc/issue', level: 'error' }),
    ])
  })

  test('article warns for a task-key match while working refuses it', () => {
    expect(docLintProfile('article').taskKey).toBe('warning')
    expect(docLintProfile('article').rules.issue).toBe('error')
    expect(docLintProfile('working').taskKey).toBe('error')
    expect(docLintProfile('working').rules.issue).toBe('error')
    expect(lintDoc(doc('See catalog number `AB-123`.', { kind: 'article' }))).toEqual([
      expect.objectContaining({
        rule: 'doc/issue',
        level: 'warning',
        message: 'contains a task key',
      }),
    ])
    expect(lintDoc(doc('See catalog number `AB-123`.'))).toEqual([
      expect.objectContaining({
        rule: 'doc/issue',
        level: 'error',
        message: 'contains a task key',
      }),
    ])
  })

  test('a task key does not hide a banned issue pattern on the same line', () => {
    expect(lintDoc(doc('DEV-880 is a workaround.', { kind: 'article' }))).toEqual([
      expect.objectContaining({
        rule: 'doc/issue',
        level: 'warning',
        message: 'contains a task key',
      }),
      expect.objectContaining({
        rule: 'doc/issue',
        level: 'error',
        message: expect.stringContaining('workaround'),
      }),
    ])
  })
  test('resume documents are exempt', () => {
    expect(lintDoc(doc('DEV-880 was formerly active on 2026-09-23.', { scope: 'resume' }))).toEqual(
      [],
    )
  })

  test('design records require their headings in order', () => {
    const body =
      '## What it is\n\nCurrent.\n\n## Build or buy\n\nBuilt.\n\n' +
      '## Why this design\n\nReason.\n\n## How it is measured\n\nRun the gate.\n'
    expect(lintDoc(doc(body, { slug: 'design-thing' }))).toEqual([
      expect.objectContaining({
        rule: 'doc/design-headings',
        message: expect.stringContaining('order'),
      }),
    ])
  })

  test('a clean design record passes with optional provisional in place', () => {
    const body =
      '## What it is\n\nCurrent behavior.\n\n## Why this design\n\nA direct rule.\n\n' +
      '## Build or buy\n\nBuilt locally.\n\n## Provisional\n\nExit when the gate reports coverage.\n\n' +
      '## How it is measured\n\nRun `bun run check`.\n'
    expect(lintDoc(doc(body, { slug: 'design-thing' }))).toEqual([])
  })

  test('a project document resolves paths against its registered project', () => {
    expect(
      lintDoc(
        doc('See `src/other.ts`.', {
          subject: 'another-project',
          referenceProjects,
        }),
      ),
    ).toEqual([])
  })

  test('a project document does not resolve paths against another project', () => {
    expect(lintDoc(doc('See `src/other.ts`.', { referenceProjects }))).toEqual([
      expect.objectContaining({ rule: 'doc/reference-path' }),
    ])
  })

  test('finished documents are exempt from stale path findings', () => {
    const stale = doc('See `src/other.ts`.', { referenceProjects })
    expect(lintDoc(stale)).toEqual([expect.objectContaining({ rule: 'doc/reference-path' })])
    expect(lintDoc({ ...stale, status: 'draft' })).toEqual([
      expect.objectContaining({ rule: 'doc/reference-path' }),
    ])
    expect(lintDoc({ ...stale, status: 'archived' })).toEqual([])
    expect(lintDoc({ ...stale, status: 'superseded' })).toEqual([])
  })

  test('archiving or revising a finished document is never refused for its content', () => {
    const current = doc('This was called legacy.')
    expect(storedDocLintRefusal({ ...current, status: 'archived' }, current)).toBeNull()
    expect(
      storedDocLintRefusal(
        { ...current, body: 'This was formerly legacy.', status: 'archived' },
        { ...current, status: 'archived' },
      ),
    ).toBeNull()
    expect(storedDocLintRefusal({ ...current, status: 'superseded' }, current)).toBeNull()
  })

  test('summarizes documents, errors, and stale reference errors by kind and status', () => {
    expect(STALE_REFERENCE_RULES).toEqual(
      new Set([
        'doc/reference-path',
        'doc/reference-symbol',
        'doc/reference-heading',
        'doc/reference-code',
        'doc/reference-script',
        'doc/line-anchor',
      ]),
    )
    const summary = summarizeDocLint([
      {
        kind: 'working',
        status: 'current',
        findings: [
          {
            rule: 'doc/reference-path',
            level: 'error',
            line: 1,
            message: 'stale path',
            remedy: 'fix it',
          },
          {
            rule: 'doc/line-anchor',
            level: 'error',
            line: 1,
            message: 'line anchor',
            remedy: 'fix it',
          },
          {
            rule: 'doc/history',
            level: 'warning',
            line: 1,
            message: 'history',
            remedy: 'fix it',
          },
        ],
      },
      {
        kind: 'article',
        status: 'current',
        findings: [
          {
            rule: 'doc/date',
            level: 'error',
            line: 1,
            message: 'date',
            remedy: 'fix it',
          },
        ],
      },
      { kind: 'working', status: 'archived', findings: [] },
      { kind: 'working', status: 'archived', findings: [] },
      { kind: 'article', status: 'superseded', findings: [] },
      {
        kind: 'article',
        status: 'draft',
        findings: [
          {
            rule: 'doc/reference-unverifiable',
            level: 'error',
            line: 1,
            message: 'checkout unavailable',
            remedy: 'fix it',
          },
        ],
      },
    ])

    expect(summary).toContainEqual({
      kind: 'working',
      status: 'current',
      documents: 1,
      errors: 2,
      staleReferenceErrors: 2,
      unverifiableReferenceErrors: 0,
    })
    expect(summary).toContainEqual({
      kind: 'article',
      status: 'current',
      documents: 1,
      errors: 1,
      staleReferenceErrors: 0,
      unverifiableReferenceErrors: 0,
    })
    expect(summary).toContainEqual({
      kind: 'working',
      status: 'archived',
      documents: 2,
      errors: 0,
      staleReferenceErrors: 0,
      unverifiableReferenceErrors: 0,
    })
    expect(summary).toContainEqual({
      kind: 'article',
      status: 'superseded',
      documents: 1,
      errors: 0,
      staleReferenceErrors: 0,
      unverifiableReferenceErrors: 0,
    })
    expect(summary).toContainEqual({
      kind: 'article',
      status: 'draft',
      documents: 1,
      errors: 1,
      staleReferenceErrors: 0,
      unverifiableReferenceErrors: 1,
    })
    expect(summary).toContainEqual({
      kind: 'working',
      status: 'draft',
      documents: 0,
      errors: 0,
      staleReferenceErrors: 0,
      unverifiableReferenceErrors: 0,
    })
  })

  test('a global document resolves paths against any registered project', () => {
    expect(
      lintDoc(doc('See `src/other.ts`.', { scope: 'global', subject: null, referenceProjects })),
    ).toEqual([])
  })

  test('a missing project checkout produces one unverifiable finding', () => {
    expect(
      lintDoc(
        doc('See `src/one.ts` and `src/two.ts`.', {
          subject: 'missing-project',
          referenceProjects: [{ name: 'missing-project', stack: 'missing', checkout: null }],
        }),
      ),
    ).toEqual([
      expect.objectContaining({
        rule: 'doc/reference-unverifiable',
        message: expect.stringContaining('missing-project'),
      }),
    ])
  })

  test('a stack document resolves against projects on its stack', () => {
    expect(
      lintDoc(
        doc('See `src/other.ts`.', {
          scope: 'stack',
          subject: 'other',
          referenceProjects,
        }),
      ),
    ).toEqual([])
  })

  test('a stack with no available checkout produces one unverifiable finding', () => {
    expect(
      lintDoc(
        doc('See `src/one.ts` and `src/two.ts`.', {
          scope: 'stack',
          subject: 'missing',
          referenceProjects: [
            { name: 'missing-one', stack: 'missing', checkout: null },
            { name: 'other', stack: 'other', checkout: checkout(['src/other.ts']) },
          ],
        }),
      ),
    ).toEqual([
      expect.objectContaining({
        rule: 'doc/reference-unverifiable',
        message: expect.stringContaining('missing'),
      }),
    ])
  })

  test('the update ratchet compares rule, level, and message without line numbers', () => {
    const baseline = lintDoc(doc('This was formerly different.'))
    const moved = lintDoc(doc('\nThis was formerly different.'))
    expect(introducedDocFindings(baseline, moved)).toEqual([])
    expect(
      introducedDocFindings(baseline, lintDoc(doc('This was formerly different.\nDEV-880.'))),
    ).toEqual([expect.objectContaining({ rule: 'doc/issue', message: 'contains a task key' })])
    const articleWarning = lintDoc(doc('DEV-880.', { kind: 'article' }))
    const workingError = lintDoc(doc('DEV-880.'))
    expect(introducedDocFindings(articleWarning, workingError)).toEqual([
      expect.objectContaining({ rule: 'doc/issue', level: 'error' }),
    ])
  })
})
