import { describe, expect, test } from 'bun:test'
import type { SQL } from 'bun'
import { DOC_SNIPPET_START, DOC_SNIPPET_STOP } from '../../../shared/doc-snippet.ts'
import { installRecordPool } from '../../test/fixtures/record-pool-injection.ts'
import {
  listPublicRecordDocs,
  normalizeDocSearchQuery,
  publicRecordDocRow,
  recordDocSearchMatchRow,
  searchPublicRecordDocs,
  searchRecordDocs,
} from './record-public-docs.ts'

describe('record public docs', () => {
  test('the public tree reads a written-summary row without its body', async () => {
    const url = 'postgres://public-doc-tree.test/record'
    let query = ''
    const tx = ((strings: TemplateStringsArray) => {
      query = strings.join('?')
      return Promise.resolve([
        {
          id: 'doc-a',
          slug: 'guide',
          title: 'Guide',
          body: null,
          summary: 'Written summary',
          featured: false,
          parent_id: null,
          position: 1,
          updated_at: '2026-12-15T12:00:00Z',
          scope: 'global',
          subject: null,
          audiences: ['customer'],
          kind: 'article',
          form: 'overview',
        },
      ])
    }) as unknown as SQL
    tx.unsafe = (() => Promise.resolve([])) as unknown as SQL['unsafe']
    const pool = { begin: (read: (transaction: SQL) => Promise<unknown>) => read(tx) } as SQL
    const restorePool = installRecordPool(url, pool)

    try {
      expect(await listPublicRecordDocs({ url })).toEqual([
        {
          id: 'doc-a',
          slug: 'guide',
          title: 'Guide',
          summary: 'Written summary',
          summarySource: 'written',
          featured: false,
          parentId: null,
          position: 1,
          updatedAt: '2026-12-15T12:00:00.000Z',
          scope: 'global',
          subject: null,
          audiences: ['customer'],
          kind: 'article',
          form: 'overview',
        },
      ])
      expect(query).toContain('CASE WHEN summary IS NULL THEN body END AS body')
    } finally {
      restorePool()
    }
  })

  test('normalizes a search query', () => {
    expect(normalizeDocSearchQuery('  public\n\t document   search  ')).toBe(
      'public document search',
    )
    expect(normalizeDocSearchQuery(' \n ')).toBe('')
  })

  test('returns an empty search without opening a database connection', async () => {
    expect(
      await searchPublicRecordDocs({ url: 'postgres://invalid.invalid/record', query: ' \n ' }),
    ).toEqual([])
    expect(
      await searchRecordDocs({
        url: 'postgres://invalid.invalid/record',
        userId: 'user-a',
        spaceId: 'space-a',
        spaceIds: ['space-a'],
        query: '',
        acrossReadableSpaces: false,
      }),
    ).toEqual([])
  })

  test('maps public document and search rows', () => {
    expect(
      publicRecordDocRow({
        id: 'doc-a',
        slug: 'guide',
        title: 'Guide',
        body: 'Read me\n:::section{audience="internal"}\nSecret\n:::',
        parent_id: null,
        position: '2',
        updated_at: '2026-10-06T18:00:00Z',
        scope: 'global',
        subject: null,
        audiences: ['customer', 'technical'],
        kind: 'article',
        form: 'overview',
      }),
    ).toEqual({
      id: 'doc-a',
      slug: 'guide',
      title: 'Guide',
      body: 'Read me\n',
      summary: 'Read me',
      summarySource: 'derived',
      featured: false,
      parentId: null,
      position: 2,
      updatedAt: '2026-10-06T18:00:00.000Z',
      scope: 'global',
      subject: null,
      audiences: ['technical', 'customer'],
      kind: 'article',
      form: 'overview',
    })
    expect(
      recordDocSearchMatchRow({
        id: 'doc-a',
        slug: 'guide',
        title: 'Guide',
        status: 'current',
        kind: 'article',
        audiences: ['customer'],
        snippet: `${DOC_SNIPPET_START}Read${DOC_SNIPPET_STOP} me`,
        body: 'Read me',
        space_name: 'Public',
      }),
    ).toEqual({
      id: 'doc-a',
      slug: 'guide',
      title: 'Guide',
      status: 'current',
      kind: 'article',
      audiences: ['customer'],
      snippet: 'Read me',
      summary: 'Read me',
      summarySource: 'derived',
      highlights: [{ start: 0, length: 4 }],
      spaceName: 'Public',
    })
  })
})
