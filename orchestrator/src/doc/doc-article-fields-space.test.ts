import { afterEach, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { withRequestedSpace } from '../../../shared/command-space.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { hostedRow, installHostedRows } from '../../test/fixtures/doc-space-selection.ts'
import { withDocsMcpClient } from '../../test/fixtures/docs-mcp-client.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { register as registerDocs } from '../commands/docs.ts'
import { db } from '../database/db.ts'
import { upsertProject } from '../project/projects.ts'
import { rememberProjectSpace } from '../project-space-cache.ts'
import type { RecordApiClient } from '../record/record-api-client.ts'
import { subjectCommandSelection } from '../subject/subject-command-space.ts'

const originalRecordUrl = process.env.BOTTEGA_RECORD_API_URL
afterEach(() => {
  if (originalRecordUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
  else process.env.BOTTEGA_RECORD_API_URL = originalRecordUrl
  installRecordApiClient(createMemoryRecordApiClient())
})

test('typed CLI and MCP article writes resolve both attachments with one hosted catalogue read', async () => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  upsertProject({
    recordId: newRecordId(),
    name: PLATFORM_SLUG,
    path: process.cwd(),
    settings: { space: 'Team docs' },
  })
  rememberProjectSpace(db(), PLATFORM_SLUG, 'team-space')
  const row = {
    ...hostedRow('team-space', 'Team docs'),
    scope: 'project',
    subject: PLATFORM_SLUG,
    slug: 'hosted-article',
    kind: 'article',
    createdAt: '2026-11-27T00:00:00.000Z',
    updatedAt: '2026-11-27T00:00:00.000Z',
  }
  const subjects = ['Hosted topic', 'Related topic'].map((name, position) => ({
    id: newRecordId(),
    project: PLATFORM_SLUG,
    name,
    definition: name,
    position,
    parentId: null,
    state: 'active' as const,
    retiredAt: null,
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt),
  }))
  const [main, related] = subjects
  const retired = { ...main!, id: newRecordId(), name: 'Old topic', retiredAt: row.updatedAt }
  const read = mock<RecordApiClient['listProjectSubjects']>(async () => ({
    items: [...subjects, retired],
    nextCursor: null,
  }))
  const write = mock<RecordApiClient['upsertDoc']>(async () => ({
    id: row.id,
    revisionId: newRecordId(),
    form: null,
    articleSubject: { id: main!.id, name: main!.name },
    relatedSubjects: [{ id: related!.id, name: related!.name }],
    sourceFiles: [],
    checkedAgainstCommit: null,
    summary: null,
  }))
  installHostedRows([row], { listProjectSubjects: read, upsertDoc: write })
  const dir = mkdtempSync(join(tmpdir(), 'space-article-'))
  try {
    const file = join(dir, 'article.md')
    writeFileSync(file, 'Article body.')
    const cli = new Command().exitOverride()
    registerDocs(cli)
    await withRequestedSpace('Team docs', () =>
      cli.parseAsync(
        [
          'doc',
          'set',
          row.slug,
          '--scope',
          'project',
          '--subject',
          PLATFORM_SLUG,
          '--title',
          'Article',
          '--file',
          file,
          '--reason',
          'Set the hosted attachments.',
          '--article-subject',
          main!.name,
          '--related-subject',
          related!.id,
        ],
        { from: 'user' },
      ),
    )
    await withDocsMcpClient(async (client) => {
      for (const attachments of [
        { article_subject: main!.name, related_subjects: [related!.id] },
        {},
      ]) {
        const result = await client.callTool({
          name: 'set_doc',
          arguments: {
            scope: 'project',
            subject: PLATFORM_SLUG,
            slug: row.slug,
            space: 'Team docs',
            title: 'Article',
            body: 'Article body.',
            reason: 'Set the hosted attachments.',
            ...attachments,
          },
        })
        expect(result.isError, JSON.stringify(result.content)).not.toBe(true)
      }
    })
    expect(read).toHaveBeenCalledTimes(2)
    for (const call of [1, 2]) {
      expect(read).toHaveBeenNthCalledWith(
        call,
        expect.objectContaining({ project: PLATFORM_SLUG, includeRetired: true }),
        { destinationSpaceId: 'team-space' },
      )
      expect(write).toHaveBeenNthCalledWith(
        call,
        expect.objectContaining({ articleSubjectId: main!.id, relatedSubjectIds: [related!.id] }),
        { destinationSpaceId: 'team-space' },
      )
    }
    expect(write).toHaveBeenCalledTimes(3)
    const selected = await withRequestedSpace('Team docs', async () =>
      (await subjectCommandSelection(PLATFORM_SLUG)).resolve(main!.name),
    )
    expect(selected.id).toBe(main!.id)
    await withDocsMcpClient(async (client) => {
      const attach = (attachments: Record<string, unknown>) =>
        client.callTool({
          name: 'set_doc',
          arguments: {
            scope: 'project',
            subject: PLATFORM_SLUG,
            slug: row.slug,
            space: 'Team docs',
            title: 'Article',
            body: 'Article body.',
            reason: 'Set one hosted attachment.',
            ...attachments,
          },
        })
      const relatedOnly = await attach({ related_subjects: [related!.name] })
      expect(relatedOnly.isError, JSON.stringify(relatedOnly.content)).not.toBe(true)
      expect(write.mock.calls[3]![0]).toMatchObject({ relatedSubjectIds: [related!.id] })
      const refused = await attach({ article_subject: retired.id })
      expect(refused.isError).toBe(true)
      expect(JSON.stringify(refused.content)).toContain('is retired')
      expect(write).toHaveBeenCalledTimes(4)
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
