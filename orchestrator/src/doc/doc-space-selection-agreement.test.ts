import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import * as bounded from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { commandSpaces, withRequestedSpace } from '../../../shared/command-space.ts'
import { gitToplevel } from '../../../shared/git.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { getDoc, listDocRevisions } from '../../test/fixtures/doc-local-read.ts'
import { setDoc as seedDoc } from '../../test/fixtures/docs.ts'
import { withDocsMcpClient } from '../../test/fixtures/docs-mcp-client.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { auditRepositoryCanon } from '../canon/canon-audit.ts'
import * as canonFiles from '../canon/canon-files.ts'
import * as canonLint from '../canon/canon-lint.ts'
import { type CanonMirrorPort, mirrorRepositoryCanon } from '../canon/canon-mirror.ts'
import { register as registerDocs } from '../commands/docs.ts'
import { register as registerReference } from '../commands/reference.ts'
import { register as registerSubjects } from '../commands/subjects.ts'
import * as commandOutput from '../commands/support.ts'
import { db } from '../database/db.ts'
import * as hubNotes from '../mcp/hub-notes.ts'
import { upsertProject } from '../project/projects.ts'
import { rememberActiveRecordSpace } from '../project-space.ts'
import { type RecordApiClient, RecordApiRequestError } from '../record/record-api-client.ts'
import type { RecordDocRevision } from '../record/record-doc-mapping.ts'
import { importCanon } from './canon-import.ts'
import { readDoc, readDocs, readDocsForWrite } from './doc-authoritative-read.ts'
import { typedDocumentSpace } from './doc-command-space.ts'
import { docCommand } from './doc-commands.ts'
import { removeReadDoc } from './doc-removal-service.ts'
import { consumeDoc, setDoc, setDocStatus } from './docs.ts'
import { publishReferenceDocs } from './reference-publish.ts'

type HostedRow = Record<string, unknown> & { id: string; spaceId: string }

const hostedRow = (spaceId: string, spaceName: string): HostedRow => ({
  id: newRecordId(),
  spaceId,
  spaceName,
  scope: 'global',
  subject: null,
  owner: null,
  slug: 'remote-global',
  title: 'Remote global',
  body: 'Hosted outside the active space.',
  delivery: 'demand',
  audiences: ['technical'],
  status: 'current',
  kind: 'working',
  position: 0,
  featured: false,
  latestRevisionId: newRecordId(),
  createdAt: '2026-11-27T00:00:00.000Z',
  updatedAt: '2026-11-27T00:00:00.000Z',
})

function installHostedRows(initial: HostedRow[], overrides: Partial<RecordApiClient> = {}) {
  let rows = [...initial]
  let reads = 0
  let identities = 0
  const deletes: Array<{ id: string; destination: string }> = []
  const memory = createMemoryRecordApiClient()
  installRecordApiClient({
    ...memory,
    whoami: async () => {
      identities++
      return {
        user: { id: 'user-a' },
        activeSpaceId: 'personal-space',
        personalSpaceId: 'personal-space',
        memberships: [
          { space_id: 'personal-space', slug: 'Personal', permission: 'write' },
          { space_id: 'team-space', slug: 'Team docs', permission: 'write' },
        ],
      }
    },
    listDocs: async (query, destination) => {
      reads++
      return {
        items: rows
          .filter((row) => query.includeDeleted || !row.deletedAt)
          .filter((row) => query.scope === undefined || row.scope === query.scope)
          .filter((row) => query.subject === undefined || row.subject === query.subject)
          .filter((row) => query.slug === undefined || row.slug === query.slug)
          .filter(
            (row) =>
              query.acrossReadableSpaces ||
              destination?.destinationSpaceId === undefined ||
              row.spaceId === destination.destinationSpaceId,
          )
          .slice(0, query.limit),
        nextCursor: null,
      }
    },
    getDoc: async (id, destination) => {
      const row = rows.find(
        (row) => row.id === id && row.spaceId === destination?.destinationSpaceId,
      )
      if (!row) throw new RecordApiRequestError('no document', 'refused', 404)
      return row
    },
    deleteDoc: async (id, _input, destination) => {
      deletes.push({ id, destination: destination.destinationSpaceId })
      rows = rows.filter((row) => row.id !== id)
      return { id, revisionId: newRecordId() }
    },
    ...overrides,
  } satisfies RecordApiClient)
  return { deletes, identities: () => identities, reads: () => reads, rows: () => rows }
}

afterEach(() => {
  delete process.env.BOTTEGA_RECORD_API_URL
  installRecordApiClient(createMemoryRecordApiClient())
})

function removeCommand(scope: string, slug: string, subject?: string, space?: string) {
  const args = ['doc', 'rm', slug, '--scope', scope, '--reason', 'test removal']
  const values = new Map([
    ['scope', scope],
    ['reason', 'test removal'],
    ...(subject ? ([['subject', subject]] as const) : []),
  ])
  return withRequestedSpace(space, () =>
    docCommand(
      'rm',
      args,
      { has: (name) => values.has(name), flag: (name) => values.get(name) },
      {
        log: () => undefined,
        error: () => undefined,
        write: () => undefined,
        stdinText: async () => '',
        stdinIsTTY: false,
        cwd: () => process.cwd(),
      },
      {
        selectDocWriteTree: () => undefined,
        collectCanonLintInput: undefined as never,
        consumeResumeHandoff: undefined as never,
        revisionHistory: async () => null,
      },
    ),
  )
}

test('unscoped list, scoped global list, show, and remove agree across readable spaces', async () => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  const remote = hostedRow('team-space', 'Team docs')
  const fixture = installHostedRows([remote])

  expect((await readDocs()).map(({ slug }) => slug)).toContain('remote-global')
  expect((await readDocs({ scope: 'global' })).map(({ slug }) => slug)).toContain('remote-global')
  expect((await readDoc('global', undefined, 'remote-global'))?.record_id).toBe(remote.id)
  await removeCommand('global', 'remote-global')
  expect(fixture.deletes).toEqual([{ id: remote.id, destination: 'team-space' }])
  expect(fixture.rows()).toEqual([])
})

test('removeReadDoc deletes a hosted row in the space where it was read', async () => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  const remote = hostedRow('team-space', 'Team docs')
  const fixture = installHostedRows([remote])
  const target = (await readDocsForWrite({ scope: 'global' })).find(
    ({ doc }) => doc?.slug === 'remote-global',
  )

  expect(target).toEqual(expect.objectContaining({ spaceId: 'team-space' }))
  expect(
    await removeReadDoc(target!, { reason: 'remove the row from the space where it was read' }),
  ).toBe(true)
  expect(fixture.deletes).toEqual([{ id: remote.id, destination: 'team-space' }])
  expect(fixture.rows()).toEqual([])
})

test('readDocsForWrite excludes an owned twin when owner is absent', async () => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  upsertProject({
    recordId: newRecordId(),
    name: PLATFORM_SLUG,
    path: process.cwd(),
    settings: { space: 'Team docs' },
  })
  const unowned = {
    ...hostedRow('team-space', 'Team docs'),
    scope: 'project',
    subject: PLATFORM_SLUG,
    slug: 'reference-twin',
    form: 'reference',
    parent_slug: 'cli',
  }
  const owned = {
    ...unowned,
    id: newRecordId(),
    owner: 'another-user',
    latestRevisionId: newRecordId(),
  }
  installHostedRows([unowned, owned])

  const targets = await readDocsForWrite({ scope: 'project', subject: PLATFORM_SLUG })

  expect(targets.map(({ doc }) => doc?.record_id)).toEqual([unowned.id])
})

test('remove refuses a cross-space miss with the address, search extent, and remedy', async () => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  installHostedRows([])

  await expect(removeCommand('global', 'missing-global')).rejects.toThrow(
    `no global/_ doc "missing-global" in every readable space; use ${PLATFORM_SLUG} doc list --scope global to see what exists`,
  )
})

test('the rm command refuses a hosted miss after one authoritative read', async () => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  const fixture = installHostedRows([])
  await expect(removeCommand('global', 'missing-global')).rejects.toThrow(
    'no global/_ doc "missing-global" in every readable space',
  )
  expect(fixture.reads()).toBe(1)
})

test('remove refuses the same global address in two spaces and names both', async () => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  installHostedRows([hostedRow('personal-space', 'Personal'), hostedRow('team-space', 'Team docs')])

  await expect(removeCommand('global', 'remote-global')).rejects.toThrow(
    'several global docs "remote-global" match spaces: Personal, Team docs; retry with --space Personal or --space Team docs',
  )
  await expect(
    setDoc({
      scope: 'global',
      subject: undefined,
      slug: 'remote-global',
      title: 'Ambiguous update',
      body: 'Do not write this.',
      reason: 'exercise set ambiguity refusal',
    }),
  ).rejects.toThrow('retry with --space Personal or --space Team docs')
  await expect(
    setDocStatus('global', undefined, 'remote-global', 'archived', null, {
      reason: 'exercise status ambiguity refusal',
    }),
  ).rejects.toThrow('retry with --space Personal or --space Team docs')
  await expect(
    consumeDoc('global', undefined, 'remote-global', {
      reason: 'exercise consume ambiguity refusal',
    }),
  ).rejects.toThrow('retry with --space Personal or --space Team docs')
})

test('a named space selects one duplicate and an unknown slug names the space list', async () => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  const personal = hostedRow('personal-space', 'Personal')
  const team = hostedRow('team-space', 'Team docs')
  const fixture = installHostedRows([personal, team])

  const selected = await withRequestedSpace('Team docs', typedDocumentSpace)
  expect(selected).toEqual({ spaceId: 'team-space', slug: 'Team docs' })
  await removeCommand('global', 'remote-global', undefined, 'Team docs')
  expect(fixture.deletes).toEqual([{ id: team.id, destination: 'team-space' }])

  await expect(withRequestedSpace('mistyped', typedDocumentSpace)).rejects.toThrow(
    `${PLATFORM_SLUG} record space list`,
  )
})

test('a subject-taking write requires a subject while the same read still finds the row', async () => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  const row = {
    ...hostedRow('team-space', 'Team docs'),
    scope: 'project',
    subject: PLATFORM_SLUG,
  }
  installHostedRows([row])

  expect((await readDoc('project', undefined, 'remote-global'))?.subject).toBe(PLATFORM_SLUG)
  await expect(removeCommand('project', 'remote-global')).rejects.toThrow(
    'project document writes require --subject',
  )
})

test('an existing hosted write refuses when its read row names no space', async () => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  const row = hostedRow('team-space', 'Team docs')
  delete (row as Partial<HostedRow>).spaceId
  installHostedRows([row])

  await expect(
    setDoc({
      scope: 'global',
      subject: undefined,
      slug: 'remote-global',
      title: 'No destination',
      body: 'This write must not fall back to the active space.',
      reason: 'exercise missing target guard',
    }),
  ).rejects.toThrow('the read target names no space')
})

test('typed addresses act on a misplaced row, name a different space, and refuse an unseen write owner', async () => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  upsertProject({
    recordId: newRecordId(),
    name: PLATFORM_SLUG,
    path: process.cwd(),
    settings: { space: 'Personal' },
  })
  const misplaced = {
    ...hostedRow('team-space', 'Team docs'),
    slug: 'misplaced-doc',
    scope: 'project',
    subject: PLATFORM_SLUG,
  }
  const fixture = installHostedRows([misplaced])

  await expect(removeCommand('project', misplaced.slug, PLATFORM_SLUG, 'Personal')).rejects.toThrow(
    'retry with --space Team docs',
  )
  expect(fixture.deletes).toEqual([])
  await removeCommand('project', misplaced.slug, PLATFORM_SLUG, 'Team docs')
  expect(fixture.deletes).toEqual([{ id: misplaced.id, destination: 'team-space' }])

  await expect(removeCommand('project', 'missing', PLATFORM_SLUG, 'Team docs')).rejects.toThrow(
    'no project/',
  )
  await expect(
    withRequestedSpace('Team docs', () =>
      docCommand(
        'set',
        ['doc', 'set', 'new-doc'],
        {
          has: (name) => ['scope', 'subject', 'reason', 'title'].includes(name),
          flag: (name) =>
            ({ scope: 'project', subject: PLATFORM_SLUG, title: 'New doc', reason: 'test' })[name],
        },
        {
          log: () => undefined,
          error: () => undefined,
          write: () => undefined,
          stdinText: async () => {
            throw new Error('stdin must not be read before owner refusal')
          },
          stdinIsTTY: false,
          cwd: () => process.cwd(),
        },
        {
          selectDocWriteTree: () => undefined,
          collectCanonLintInput: undefined as never,
          consumeResumeHandoff: undefined as never,
          revisionHistory: async () => null,
        },
      ),
    ),
  ).rejects.toThrow('retry with --space Personal')
})

test('doc owner commands refuse the wrong space before writes, and a typed list ignores the checkout project', async () => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  const checkout = gitToplevel(process.cwd())!
  upsertProject({
    recordId: newRecordId(),
    name: PLATFORM_SLUG,
    path: checkout,
    canon: true,
    settings: { space: 'Personal', managedContext: true },
  })
  const remote = { ...hostedRow('team-space', 'Team docs'), slug: 'selected-doc' }
  const home = { ...hostedRow('personal-space', 'Personal'), slug: 'unselected-doc' }
  const fixture = installHostedRows([remote, home])
  const output: string[] = []
  const log = spyOn(commandOutput, 'log').mockImplementation((value) => output.push(String(value)))
  const invoke = (argv: string[], space: string) => {
    const cmd = new Command().exitOverride()
    registerDocs(cmd)
    registerReference(cmd)
    registerSubjects(cmd)
    const relative = ['subject', 'reference', 'canon'].includes(argv[1]!) ? argv.slice(1) : argv
    return withRequestedSpace(space, () => cmd.parseAsync(relative, { from: 'user' }))
  }
  try {
    const project = ['--project', PLATFORM_SLUG]
    const tree = ['--cwd', checkout]
    const commands: Record<string, string[]> = {
      'doc canon audit': project,
      'doc canon check': tree,
      'doc canon diff': tree,
      'doc canon eval': project,
      'doc canon hydrate': [...project, ...tree],
      'doc canon import': [...project, ...tree],
      'doc canon lint': [...project, ...tree],
      'doc canon list': project,
      'doc canon mirror': project,
      'doc reference publish': [],
      'doc resumes': tree,
      'doc subject add': [PLATFORM_SLUG, 'Topic'],
      'doc subject define': [PLATFORM_SLUG, 'Topic'],
      'doc subject list': [PLATFORM_SLUG],
      'doc subject rename': [PLATFORM_SLUG, 'Topic', 'Other'],
      'doc subject reorder': [PLATFORM_SLUG, 'Topic'],
      'doc subject retire': [PLATFORM_SLUG, 'Topic'],
    }
    expect(Object.keys(commands).sort()).toEqual(
      Object.entries(commandSpaces)
        .filter(
          ([path, kind]) =>
            path.startsWith('doc ') && !path.startsWith('doc port ') && kind === 'owner',
        )
        .map(([path]) => path)
        .sort(),
    )
    for (const [path, flags] of Object.entries(commands))
      await expect(invoke([...path.split(' '), ...flags], 'Team docs')).rejects.toThrow(
        'retry with --space Personal',
      )
    expect(fixture.reads()).toBe(0)
    expect(fixture.deletes).toEqual([])
    await invoke(['doc', 'list', '--json'], 'Team docs')
    expect(JSON.parse(output[0] ?? '[]').map(({ slug }: { slug: string }) => slug)).toEqual([
      'selected-doc',
    ])
    await expect(
      invoke(['doc', 'list', '--scope', 'project', '--subject', PLATFORM_SLUG], 'Team docs'),
    ).rejects.toThrow('retry with --space Personal')
  } finally {
    log.mockRestore()
  }
})

test('typed import checks every project before writing the first document', async () => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  const dir = mkdtempSync(join(tmpdir(), 'typed-doc-import-'))
  try {
    upsertProject({
      recordId: newRecordId(),
      name: PLATFORM_SLUG,
      path: process.cwd(),
      settings: { space: 'Personal' },
    })
    const fixture = installHostedRows([])
    for (const part of ['global/_', `project/${PLATFORM_SLUG}`]) {
      mkdirSync(join(dir, part), { recursive: true })
      writeFileSync(join(dir, part, 'test.md'), '---\ntitle: "Title"\n---\n\nBody.\n')
    }
    const program = new Command().exitOverride()
    registerDocs(program)
    await expect(
      withRequestedSpace('Team docs', () =>
        program.parseAsync(['doc', 'import', dir, '--reason', 'Test the complete preflight'], {
          from: 'user',
        }),
      ),
    ).rejects.toThrow('retry with --space Personal')
    expect(fixture.reads()).toBe(0)
    expect(fixture.rows()).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function invokeDoc(argv: string[], space?: string) {
  const cmd = new Command().exitOverride()
  registerDocs(cmd)
  registerSubjects(cmd)
  return withRequestedSpace(space, () => cmd.parseAsync(argv, { from: 'user' }))
}

test('typed project rm without a subject refuses a second match before deleting', async () => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  const fixture = installHostedRows(
    ['alpha', 'beta'].map((subject) => ({
      ...hostedRow('team-space', 'Team docs'),
      scope: 'project',
      subject,
    })),
  )
  await expect(removeCommand('project', 'remote-global', undefined, 'Team docs')).rejects.toThrow(
    'match subjects: alpha, beta',
  )
  expect(fixture.deletes).toEqual([])
})

async function seedPersonalDoc(input: Parameters<typeof seedDoc>[0]) {
  const doc = await seedDoc(input)
  db().query('UPDATE doc SET space_id=? WHERE record_id=?').run('personal-space', doc.record_id)
  return getDoc(doc.scope, doc.subject, doc.slug, doc.owner)!
}

test.each(['set', 'create', 'restore', 'rm'] as const)(
  'typed %s leaves another space’s cached document and revisions intact',
  async (verb) => {
    const slug = 'remote-global'
    const cached = await seedPersonalDoc({
      scope: 'global',
      subject: null,
      slug,
      title: 'Cached',
      body: 'Cached body.',
    })
    const revisions = listDocRevisions('global', null, slug)
    process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
    const remote = hostedRow('team-space', 'Team docs')
    const result = { id: remote.id, revisionId: newRecordId() }
    const upsertDoc = async (
      input: Parameters<RecordApiClient['upsertDoc']>[0],
      destination: { destinationSpaceId: string },
    ) => {
      expect(destination.destinationSpaceId).toBe('team-space')
      expect(input.id).toBe(verb === 'create' ? undefined : remote.id)
      return result
    }
    const restoreDoc = async (
      id: string,
      _input: unknown,
      destination: { destinationSpaceId: string },
    ) => {
      expect(destination.destinationSpaceId).toBe('team-space')
      expect(id).toBe(remote.id)
      return result
    }
    const fixture = installHostedRows(verb === 'create' ? [] : [remote], {
      upsertDoc,
      restoreDoc,
      listRevisions: async () => [hostedRevision(remote)],
    })
    if (verb === 'rm') {
      await removeCommand('global', slug, undefined, 'Team docs')
      expect(fixture.deletes).toEqual([{ id: remote.id, destination: 'team-space' }])
    } else if (verb === 'restore') {
      await invokeDoc(
        ['doc', 'restore', 'global', '-', slug, '1', '--reason', 'Test restore'],
        'Team docs',
      )
    } else {
      const dir = mkdtempSync(join(tmpdir(), 'typed-set-'))
      const body = join(dir, 'body.md')
      writeFileSync(body, 'New body.')
      const log = spyOn(commandOutput, 'log').mockImplementation(() => {})
      try {
        await invokeDoc(
          [
            'doc',
            'set',
            slug,
            '--scope',
            'global',
            '--title',
            'New title',
            '--file',
            body,
            '--delivery',
            'demand',
            '--reason',
            'Test update',
          ],
          'Team docs',
        )
        expect(log).toHaveBeenCalled()
      } finally {
        log.mockRestore()
        rmSync(dir, { recursive: true, force: true })
      }
    }
    expect(getDoc('global', null, slug)).toEqual(cached)
    expect(listDocRevisions('global', null, slug)).toEqual(revisions)
  },
)

function hostedRevision(row: HostedRow): RecordDocRevision {
  return {
    id: String(row.latestRevisionId),
    docId: row.id,
    scope: 'global',
    subject: null,
    owner: null,
    slug: String(row.slug),
    op: 'create',
    title: String(row.title),
    body: String(row.body),
    withheldForAudience: false,
    delivery: 'demand',
    audiences: ['technical'],
    parentId: null,
    position: 0,
    featured: false,
    status: 'current',
    kind: 'working',
    form: null,
    articleSubject: null,
    relatedSubjects: [],
    sourceFiles: [],
    checkedAgainstCommit: null,
    summary: null,
    replacementSlug: null,
    author: 'fixture',
    authorName: null,
    reason: 'Fixture revision',
    sessionId: null,
    at: String(row.createdAt),
  }
}

test('docs MCP reads and writes the named document space outside the active space', async () => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  rememberActiveRecordSpace(db(), 'personal-space')
  const other = {
    ...hostedRow('team-space', 'Team docs'),
    title: 'Team document',
    body: '---\nstatus: open\n---\n\nTeam document body.\n',
  }
  const active = { ...hostedRow('personal-space', 'Personal'), title: 'Personal document' }
  const effects: unknown[] = []
  const fixture = installHostedRows([other, active], {
    upsertDoc: async (input, destination) => {
      effects.push([input.id, destination.destinationSpaceId])
      return { id: other.id, revisionId: newRecordId() }
    },
    consumeDoc: async (id, _input, destination) => {
      effects.push([id, destination.destinationSpaceId])
      return { id, revisionId: newRecordId(), alreadyConsumed: false }
    },
    listRevisions: async (id, destination) => {
      expect(id).toBe(other.id)
      expect(destination?.destinationSpaceId).toBe('team-space')
      return [hostedRevision(other)]
    },
  })
  const address = { scope: 'global', slug: 'remote-global', space: 'Team docs' }
  const write = { ...address, reason: 'Verify the selected document space.' }
  await withDocsMcpClient(async (client) => {
    for (const [name, args] of [
      ['list_docs', { scope: 'global', space: 'Team docs' }],
      ['get_doc', address],
      ['get_doc', { ...address, audience: 'technical' }],
    ] as const) {
      const response = await client.callTool({ name, arguments: args })
      expect(response.isError, name).not.toBe(true)
      expect(JSON.stringify(response.content), name).toContain('Team document')
      expect(JSON.stringify(response.content), name).not.toContain('Personal document')
    }
    const history = await client.callTool({ name: 'list_doc_revisions', arguments: address })
    expect(history.isError).not.toBe(true)
    expect(JSON.stringify(history.content)).toContain(String(other.latestRevisionId))
    for (const [name, args] of [
      ['set_doc', { ...write, title: 'Revised', body: 'Revised content.' }],
      ['set_doc_status', { ...write, status: 'archived' }],
      ['consume_doc', address],
      ['remove_doc', write],
    ] as const) {
      const response = await client.callTool({ name, arguments: args })
      expect(response.isError, `${name} ${JSON.stringify(response.content)}`).not.toBe(true)
    }
  })
  expect(effects).toEqual(Array.from({ length: 3 }, () => [other.id, 'team-space']))
  expect(fixture.deletes).toEqual([{ id: other.id, destination: 'team-space' }])
  expect(fixture.rows()).toEqual([active])
})

test('named revision reads verify the hosted parent document space', async () => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  const row = hostedRow('team-space', 'Team docs')
  const revision = hostedRevision(row)
  rememberActiveRecordSpace(db(), 'personal-space')
  installHostedRows([row], {
    async getDocRevision(id, destination) {
      if (id === revision.id && destination?.destinationSpaceId === row.spaceId) return revision
      throw new RecordApiRequestError('no revision', 'refused', 404)
    },
  })
  await withDocsMcpClient(async (client) => {
    const refused = await client.callTool({
      name: 'get_doc_revision',
      arguments: { id: revision.id, space: 'Personal' },
    })
    expect(refused.isError).toBe(true)
    expect(JSON.stringify(refused.content)).toContain('retry with --space Team docs')
    const allowed = await client.callTool({
      name: 'get_doc_revision',
      arguments: { id: revision.id, space: 'Team docs' },
    })
    expect(allowed.isError).not.toBe(true)
    expect(JSON.stringify(allowed.content)).toContain(revision.id)
  })
})

test('typed history and restore use the newest tombstone revision when no live row exists', async () => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  const older = { ...hostedRow('team-space', 'Team docs'), deletedAt: '2026-11-29' }
  const remote = {
    ...hostedRow('team-space', 'Team docs'),
    deletedAt: '2026-12-01',
    updatedAt: '2026-12-01T00:00:00.000Z',
  }
  const home = hostedRow('personal-space', 'Personal')
  const created = { ...hostedRevision(remote), id: newRecordId() }
  const tombstone = { ...hostedRevision(remote), op: 'delete' as const, at: remote.deletedAt }
  const restore = mock(
    async (
      id: string,
      input: { expectedRevision?: string; revisionId: string },
      destination: { destinationSpaceId: string },
    ) => {
      expect(id).toBe(remote.id)
      expect(input.expectedRevision).toBe(tombstone.id)
      expect(input.revisionId).toBe(created.id)
      expect(destination.destinationSpaceId).toBe('team-space')
      return { id, revisionId: newRecordId() }
    },
  )
  installHostedRows([home, older, remote], {
    listRevisions: async (id) =>
      id === remote.id ? [tombstone, created] : [hostedRevision(older)],
    restoreDoc: restore,
  })
  const log = spyOn(commandOutput, 'log').mockImplementation(() => {})
  try {
    await invokeDoc(['doc', 'history', 'global', '-', 'remote-global', '--json'], 'Team docs')
    const latest = JSON.parse(String(log.mock.calls[0]?.[0]))[0]
    expect(latest.record_id).toBe(tombstone.id)
    await invokeDoc(
      [
        'doc',
        'restore',
        'global',
        '-',
        'remote-global',
        '1',
        '--expect',
        latest.record_id,
        '--reason',
        'Recover deleted document',
      ],
      'Team docs',
    )
    expect(restore).toHaveBeenCalledTimes(1)
  } finally {
    log.mockRestore()
  }
})

test.each(['history', 'restore'] as const)(
  'typed %s uses the live document after deletion and recreation',
  async (verb) => {
    process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
    const deleted = { ...hostedRow('team-space', 'Team docs'), deletedAt: '2026-11-28' }
    const live: HostedRow = {
      ...hostedRow('team-space', 'Team docs'),
      updatedAt: '2026-11-29T00:00:00.000Z',
    }
    const restore = mock(async (id: string) => ({ id, revisionId: newRecordId() }))
    installHostedRows([deleted, live], {
      listRevisions: async (id) => [hostedRevision(id === live.id ? live : deleted)],
      restoreDoc: restore,
    })
    const log = spyOn(commandOutput, 'log').mockImplementation(() => {})
    const argv = ['doc', verb, 'global', '-', 'remote-global']
    try {
      if (verb === 'history') {
        await invokeDoc([...argv, '--json'], 'Team docs')
        expect(JSON.parse(String(log.mock.calls[0]?.[0]))[0].record_id).toBe(live.latestRevisionId)
      } else {
        await invokeDoc(
          [...argv, '1', '--expect', String(live.latestRevisionId), '--reason', 'Test restore'],
          'Team docs',
        )
        expect(restore.mock.calls.map(([id]) => id)).toEqual([live.id])
      }
    } finally {
      log.mockRestore()
    }
  },
)

test('typed subject list reads memberships once', async () => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  upsertProject({
    recordId: newRecordId(),
    name: 'subject-team',
    path: process.cwd(),
    settings: { space: 'Team docs' },
  })
  const fixture = installHostedRows([], {
    listProjectSubjects: async () => ({ items: [], nextCursor: null }),
  })
  await invokeDoc(['subject', 'list', 'subject-team', '--json'], 'Team docs')
  expect(fixture.identities()).toBe(1)
})

test('typed reorder sends its order to the selected destination', async () => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  const remote = hostedRow('team-space', 'Team docs')
  const reorder = mock(
    async (input: { orderedIds: string[] }, destination: { destinationSpaceId: string }) => {
      expect(destination.destinationSpaceId).toBe('team-space')
      expect(input.orderedIds).toEqual([remote.id])
      return { orderedIds: input.orderedIds }
    },
  )
  installHostedRows([remote], { reorderDocs: reorder })
  await invokeDoc(['doc', 'reorder', '--scope', 'global', '--slug', 'remote-global'], 'Team docs')
  expect(reorder).toHaveBeenCalledTimes(1)
})

test.each(['slug', 'UUID'] as const)(
  'typed reorder resolves an out-of-space %s before refusing',
  async (kind) => {
    process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
    const home = hostedRow('personal-space', 'Personal')
    installHostedRows([home], {
      reorderDocs: async () => {
        throw new Error('unexpected reorder')
      },
    })
    await expect(
      invokeDoc(
        [
          'doc',
          'reorder',
          '--scope',
          'global',
          '--slug',
          kind === 'slug' ? String(home.slug) : home.id,
        ],
        'Team docs',
      ),
    ).rejects.toThrow('retry with --space Personal')
  },
)

test('typed doc search passes the space to retrieval and reads hosted result metadata', async () => {
  await seedPersonalDoc({
    scope: 'global',
    subject: null,
    slug: 'remote-global',
    title: 'Cached',
    body: 'Cached body.',
  })
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  installHostedRows([{ ...hostedRow('team-space', 'Team docs'), summary: 'Hosted summary.' }])
  const run = spyOn(bounded, 'startBounded').mockResolvedValue({
    stdout: JSON.stringify({
      query: 'search',
      k: 5,
      contract: { model: 'fixture', dimension: 1, instructionVersion: '1' },
      refresh: { embedded: 0, deleted: 0, unchanged: 0, stale: 0 },
      results: [
        {
          scope: 'global',
          subject: null,
          slug: 'remote-global',
          title: 'Remote global',
          status: 'current',
          headingPath: [],
          snippet: 'Hosted',
          truncated: false,
          embeddingScore: 1,
          rerankScore: 1,
        },
      ],
    }),
    stderr: '',
    exitCode: 0,
  } as Awaited<ReturnType<typeof bounded.startBounded>>)
  const log = spyOn(commandOutput, 'log').mockImplementation(() => {})
  try {
    await invokeDoc(['doc', 'search', 'search', '--json'], 'Team docs')
    expect(run.mock.calls[0]?.[0].slice(-2)).toEqual(['--space', 'team-space'])
    expect(JSON.parse(String(log.mock.calls[0]?.[0])).results[0].summary).toBe('Hosted summary.')
    await withDocsMcpClient(async (client) => {
      const result = await client.callTool({
        name: 'search_docs',
        arguments: { query: 'search', space: 'Team docs' },
      })
      expect(result.isError).not.toBe(true)
      expect(run.mock.calls[1]?.[0].slice(-2)).toEqual(['--space', 'team-space'])
      expect(JSON.stringify(result.content)).toContain('Hosted summary.')
    })
  } finally {
    log.mockRestore()
    run.mockRestore()
  }
})

function registerCanonSpaceProjects() {
  const home = 'unselected-canon'
  const team = 'selected-canon'
  upsertProject({
    recordId: newRecordId(),
    name: home,
    path: '/fixture/unselected-canon',
    canon: true,
    settings: { space: 'Personal', managedContext: true },
  })
  upsertProject({
    recordId: newRecordId(),
    name: team,
    path: '/fixture/selected-canon',
    canon: true,
    settings: { space: 'Team docs', managedContext: true },
  })
  return { home, team }
}

test('canon mirror only visits selected projects', async () => {
  const { team } = registerCanonSpaceProjects()
  const results = await mirrorRepositoryCanon({
    selectedProjects: new Set([team]),
    dryRun: true,
    port: {} as CanonMirrorPort,
  })
  expect(results.map(({ project }) => project)).toEqual([team])
})

test('canon audit reads and files notes only for selected projects', async () => {
  const { team } = registerCanonSpaceProjects()
  const path = '/fixture/selected-canon'
  const read = spyOn(canonFiles, 'collectCanonLintInput').mockReturnValue({
    files: [],
    trackedPaths: [],
    packageScripts: [],
    sourceTexts: [],
  })
  const lint = spyOn(canonLint, 'lintCanon').mockImplementation(() => ({
    summary: {
      tiers: {
        entry: null,
        alwaysOn: { bytes: 0, limit: 1 },
        rules: [],
        contexts: [],
        references: [],
        cards: [],
      },
      chains: [],
    },
    findings: [
      {
        project: team,
        rule: 'canon/reference',
        file: 'AGENTS.md',
        line: 1,
        message: 'Missing fixture target',
      },
    ],
  }))
  const list = spyOn(hubNotes, 'listHubNotes').mockResolvedValue([])
  const file = spyOn(hubNotes, 'fileNote').mockImplementation(async () => undefined as never)
  try {
    const audit = await auditRepositoryCanon({ dryRun: false, selectedProjects: new Set([team]) })
    expect(audit.projects.map(({ project }) => project)).toEqual([team])
    expect(read.mock.calls).toEqual([[path]])
    expect(list.mock.calls).toEqual([[team, { cwd: path }]])
    expect(file.mock.calls.map(([, options]) => options?.cwd)).toEqual([path])
  } finally {
    for (const spy of [read, lint, list, file]) spy.mockRestore()
  }
})

test('canon list reads only the typed space', async () => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  const { team } = registerCanonSpaceProjects()
  const canonRow = (spaceId: string, slug: string) => ({
    ...hostedRow(spaceId, spaceId),
    scope: 'canon',
    subject: team,
    slug,
  })
  installHostedRows([
    canonRow('personal-space', 'other.md'),
    canonRow('team-space', 'selected.md'),
    { ...canonRow('personal-space', 'other-global.md'), subject: null },
    { ...canonRow('team-space', 'selected-global.md'), subject: null },
  ])
  const log = spyOn(commandOutput, 'log').mockImplementation(() => {})
  try {
    await invokeDoc(['canon', 'list', '--project', team], 'Team docs')
    expect(log.mock.calls.map(([line]) => String(line).trim().split(/\s+/).slice(0, 2))).toEqual([
      ['_', 'selected-global.md'],
      [team, 'selected.md'],
    ])
  } finally {
    log.mockRestore()
  }
})

test('typed consume leaves another space’s cached document and revisions intact', async () => {
  const slug = 'remote-global'
  const cached = await seedPersonalDoc({
    scope: 'global',
    subject: null,
    slug,
    title: 'Cached',
    body: 'Cached body.',
  })
  const revisions = listDocRevisions('global', null, slug)
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  const remote = {
    ...hostedRow('team-space', 'Team docs'),
    body: '---\nstatus: open\n---\n\nResume body.\n',
  }
  installHostedRows([remote], {
    consumeDoc: async (id, _input, destination) => {
      expect(id).toBe(remote.id)
      expect(destination.destinationSpaceId).toBe('team-space')
      return { id, revisionId: newRecordId(), alreadyConsumed: false }
    },
  })
  await invokeDoc(
    ['doc', 'consume', slug, '--scope', 'global', '--reason', 'Test consume'],
    'Team docs',
  )
  expect(getDoc('global', null, slug)).toEqual(cached)
  expect(listDocRevisions('global', null, slug)).toEqual(revisions)
})

test('typed canon import leaves other-space cached updates and deletions for the next pull', async () => {
  const team = 'typed-canon-import'
  const projectId = newRecordId()
  upsertProject({
    recordId: projectId,
    name: team,
    path: process.cwd(),
    settings: { space: 'Team docs' },
  })
  const slugs = ['AGENTS.md', '.agents/rules/cached.md']
  const cached = await Promise.all(
    slugs.map((slug) =>
      seedPersonalDoc({
        scope: 'canon',
        subject: team,
        slug,
        title: 'Cached',
        body: 'Cached body.',
        delivery: 'demand',
        allowCanonBootstrap: true,
        collectCanonLintInput: () => ({
          files: [],
          trackedPaths: [],
          packageScripts: [],
          sourceTexts: [],
        }),
      }),
    ),
  )
  const history = slugs.map((slug) => listDocRevisions('canon', team, slug))
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  const [update, remove] = slugs.map((slug) => ({
    ...hostedRow('team-space', 'Team docs'),
    scope: 'canon',
    subject: team,
    latestRevisionId: newRecordId(),
    slug,
  }))
  const rows = [{ slug: update!.slug, id: update!.id, revisionId: newRecordId() }]
  const deletions = [{ slug: remove!.slug, id: remove!.id, revisionId: newRecordId() }]
  installHostedRows([update!, remove!], {
    importCanon: async (input, destination) => {
      expect(destination.destinationSpaceId).toBe('team-space')
      expect(input.expectedRevisions).toEqual(
        Object.fromEntries([update!, remove!].map((row) => [row.slug, row.latestRevisionId])),
      )
      return { rows, deletions, findings: [], bootstrap: false }
    },
  })
  expect(
    await importCanon({
      address: { kind: 'project', subject: team, projectId },
      rows: [{ slug: 'AGENTS.md', body: '# Updated\n\nHosted revision.' }],
      reason: 'Test canon cache guard',
      selectedSpace: { spaceId: 'team-space', slug: 'Team docs' },
    }),
  ).toMatchObject({ rows, deletions })
  expect(slugs.map((slug) => getDoc('canon', team, slug))).toEqual(cached)
  expect(slugs.map((slug) => listDocRevisions('canon', team, slug))).toEqual(history)
})

test('typed reference publish leaves an out-of-space cached reference intact', async () => {
  const root = mkdtempSync(join(tmpdir(), 'typed-reference-publish-'))
  try {
    mkdirSync(join(root, 'docs/reference'), { recursive: true })
    const file = 'docs/reference/index.md'
    writeFileSync(join(root, file), '# Command reference\n\nNew index.')
    upsertProject({
      recordId: newRecordId(),
      name: PLATFORM_SLUG,
      path: root,
      settings: { space: 'Team docs' },
    })
    const cached = await seedPersonalDoc({
      scope: 'project',
      subject: PLATFORM_SLUG,
      slug: 'cli',
      title: 'Cached',
      body: 'Cached index.',
    })
    const history = listDocRevisions('project', PLATFORM_SLUG, 'cli')
    process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
    const index = {
      ...hostedRow('team-space', 'Team docs'),
      scope: 'project',
      subject: PLATFORM_SLUG,
      slug: 'cli',
      form: 'reference',
      kind: 'article',
    }
    installHostedRows([index], {
      upsertDoc: async (input, destination) => {
        expect(input.id).toBe(index.id)
        expect(destination.destinationSpaceId).toBe('team-space')
        return {
          id: index.id,
          revisionId: newRecordId(),
          form: input.form,
          articleSubject: null,
          relatedSubjects: [],
          sourceFiles: input.sourceFiles,
          checkedAgainstCommit: input.checkedAgainstCommit,
          summary: input.summary,
        }
      },
    })
    expect(
      await publishReferenceDocs(root, [file], { spaceId: 'team-space', slug: 'Team docs' }),
    ).toEqual([{ slug: 'cli', disposition: 'updated' }])
    expect(getDoc('project', PLATFORM_SLUG, 'cli')).toEqual(cached)
    expect(listDocRevisions('project', PLATFORM_SLUG, 'cli')).toEqual(history)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
