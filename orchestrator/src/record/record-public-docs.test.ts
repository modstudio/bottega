import { describe, expect, test } from 'bun:test'
import { DOC_SNIPPET_START, DOC_SNIPPET_STOP } from '../../../shared/doc-snippet.ts'
import { createHostedRecordFixture, pgliteSql } from '../../test/fixtures/hosted-record.ts'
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
  test('the public tree projects bodies only for summaries that need derivation', async () => {
    const url = 'postgres://public-doc-tree.test/record'
    const spaceId = '01990000-0000-7000-8000-000000002230'
    const userId = '01990000-0000-7000-8000-000000002231'
    const projectId = '01990000-0000-7000-8000-000000002232'
    const database = await createHostedRecordFixture({ spaceId, userId })
    await database.exec(`
      RESET ROLE;
      INSERT INTO project (id, space_id, name, created_at)
      VALUES ('${projectId}', '${spaceId}', 'public-doc-tree', now());
      INSERT INTO public_doc_space (id, space_id, project_id)
      VALUES ('01990000-0000-7000-8000-000000002233', '${spaceId}', '${projectId}');
      INSERT INTO doc (
        id, space_id, project_id, scope, subject, slug, title, body, summary, delivery,
        audiences, kind, form, position, status, created_at, updated_at
      ) VALUES
        ('01990000-0000-7000-8000-000000002234', '${spaceId}', '${projectId}',
         'global', NULL, 'written', 'Written', 'Body must not be projected.', 'Written summary',
         'demand', ARRAY['customer'], 'article', 'overview', 1, 'current', now(), '2026-12-15T12:00:00Z'),
        ('01990000-0000-7000-8000-000000002235', '${spaceId}', '${projectId}',
         'global', NULL, 'null-summary', 'Null summary', 'Null derived summary.\n\nMore.', NULL,
         'demand', ARRAY['customer'], 'article', 'overview', 2, 'current', now(), '2026-12-15T12:00:00Z'),
        ('01990000-0000-7000-8000-000000002236', '${spaceId}', '${projectId}',
         'global', NULL, 'blank-summary', 'Blank summary', 'Blank derived summary.\n\nMore.', E' \t\n',
         'demand', ARRAY['customer'], 'article', 'overview', 3, 'current', now(), '2026-12-15T12:00:00Z');
      SET ROLE record_actor;
    `)
    const restorePool = installRecordPool(url, pgliteSql(database))

    try {
      expect(await listPublicRecordDocs({ url })).toEqual([
        {
          id: '01990000-0000-7000-8000-000000002234',
          slug: 'written',
          title: 'Written',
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
        {
          id: '01990000-0000-7000-8000-000000002235',
          slug: 'null-summary',
          title: 'Null summary',
          summary: 'Null derived summary.',
          summarySource: 'derived',
          featured: false,
          parentId: null,
          position: 2,
          updatedAt: '2026-12-15T12:00:00.000Z',
          scope: 'global',
          subject: null,
          audiences: ['customer'],
          kind: 'article',
          form: 'overview',
        },
        {
          id: '01990000-0000-7000-8000-000000002236',
          slug: 'blank-summary',
          title: 'Blank summary',
          summary: 'Blank derived summary.',
          summarySource: 'derived',
          featured: false,
          parentId: null,
          position: 3,
          updatedAt: '2026-12-15T12:00:00.000Z',
          scope: 'global',
          subject: null,
          audiences: ['customer'],
          kind: 'article',
          form: 'overview',
        },
      ])
    } finally {
      restorePool()
      await database.close()
    }
  }, 15_000)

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
