import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { migratedTestDatabase } from '../database/test-database.fixture.ts'
import type { RecordIdentity } from './record-auth.ts'
import type { DocOwnerRepairDependencies } from './record-doc-owner-repair.ts'
import { repairDocOwners } from './record-doc-owner-repair.ts'
import type { DocOwnerAddress, DocOwnerReport } from './record-doc-owner-report.ts'

const personal = 'personal'
const legacy = 'legacy'
const firstAddress = { scope: 'settings', subject: null, owner: null, slug: 'first' }
const secondAddress = { scope: 'canon', subject: null, owner: null, slug: 'second' }
const personalAddress = { scope: 'settings', subject: null, owner: null, slug: 'personal' }

function hostedRow(address: DocOwnerAddress, overrides: Record<string, unknown> = {}) {
  return {
    id: `${address.slug}-source`,
    ...address,
    title: address.slug,
    body: `${address.slug} body`,
    delivery: 'inject',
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
    latestRevisionId: `${address.slug}-revision`,
    deletedAt: null,
    ...overrides,
  }
}

type Fixture = ReturnType<typeof repairFixture>

function repairFixture(
  sourceRows = [hostedRow(firstAddress), hostedRow(secondAddress)],
  personalRows: Array<Record<string, unknown>> = [],
) {
  const spaces = new Map<string, Array<Record<string, unknown>>>([
    [legacy, sourceRows],
    [personal, personalRows],
  ])
  const calls = { put: 0, delete: 0 }
  let failDelete = false
  const identity = {
    user: { id: 'user' },
    activeSpaceId: legacy,
    personalSpaceId: personal,
    memberships: [
      { space_id: personal, slug: 'me', permission: 'write' },
      { space_id: legacy, slug: 'old', permission: 'write' },
    ],
  } satisfies RecordIdentity

  const client = (spaceId: string) => ({
    listDocs: async (query: Record<string, unknown>) => {
      const items = (spaces.get(spaceId) ?? []).filter(
        (row) =>
          row.deletedAt == null &&
          (query.scope === undefined || row.scope === query.scope) &&
          (query.subject === undefined || row.subject === query.subject) &&
          (query.owner === undefined || row.owner === query.owner) &&
          (query.slug === undefined || row.slug === query.slug),
      )
      return { items, unreadable: [], nextCursor: null }
    },
    upsertDoc: async (input: Record<string, unknown>) => {
      calls.put += 1
      const rows = spaces.get(spaceId)!
      if (
        rows.some(
          (row) =>
            row.deletedAt == null &&
            row.scope === input.scope &&
            row.subject === input.subject &&
            row.owner === input.owner &&
            row.slug === input.slug,
        )
      )
        throw new Error('document already exists')
      const row = hostedRow(
        {
          scope: String(input.scope),
          subject: input.subject == null ? null : String(input.subject),
          owner: input.owner == null ? null : String(input.owner),
          slug: String(input.slug),
        },
        { ...input, id: `${String(input.slug)}-personal`, latestRevisionId: 'created-revision' },
      )
      rows.push(row)
      return { id: row.id, revisionId: row.latestRevisionId }
    },
    deleteDoc: async (id: string) => {
      calls.delete += 1
      if (failDelete) {
        failDelete = false
        throw new Error('stale revision')
      }
      const row = (spaces.get(spaceId) ?? []).find((candidate) => candidate.id === id)
      if (!row) throw new Error('missing document')
      row.deletedAt = 'now'
      return { id, revisionId: 'delete-revision' }
    },
  })

  const report = (): DocOwnerReport => ({
    hosted: [
      {
        spaceId: personal,
        slug: 'me',
        personal: true,
        projectLess: (spaces.get(personal) ?? [])
          .filter((row) => row.deletedAt == null)
          .map((row) => ({
            scope: String(row.scope),
            subject: row.subject == null ? null : String(row.subject),
            owner: row.owner == null ? null : String(row.owner),
            slug: String(row.slug),
          })),
      },
      {
        spaceId: legacy,
        slug: 'old',
        personal: false,
        projectLess: (spaces.get(legacy) ?? [])
          .filter((row) => row.deletedAt == null)
          .map((row) => ({
            scope: String(row.scope),
            subject: row.subject == null ? null : String(row.subject),
            owner: row.owner == null ? null : String(row.owner),
            slug: String(row.slug),
          })),
      },
    ],
    localDocs: 0,
    localChanges: [],
    localUndetermined: [],
  })
  const dependencies: DocOwnerRepairDependencies = {
    apiClient: { whoami: async () => identity, listDocs: client(legacy).listDocs as never },
    gather: async () => report(),
    personalClient: async () => client(personal) as never,
    sourceClient: async (_address, spaceId) => client(spaceId) as never,
  }
  return {
    spaces,
    calls,
    dependencies,
    report,
    failNextDelete: () => {
      failDelete = true
    },
  }
}

async function run(
  fixture: Fixture,
  input: { write: boolean; only?: readonly string[] },
): Promise<{ code: number; output: string }> {
  using database = migratedTestDatabase()
  const lines: string[] = []
  const result = await repairDocOwners(
    { write: input.write, only: input.only ?? [] },
    { log: (line) => lines.push(line) },
    database,
    fixture.dependencies,
  )
  return { code: result.exitCode, output: lines.join('\n') }
}

test('dry run lists exactly the report rows, supports --only, and makes no writes', async () => {
  const fixture = repairFixture()
  const dry = await run(fixture, { write: false })
  expect(dry.code).toBe(0)
  expect(dry.output.split('\n')).toEqual([
    'settings/_/first\told\twould move',
    'canon/_/second\told\twould move',
  ])
  expect(fixture.calls).toEqual({ put: 0, delete: 0 })

  const selected = await run(fixture, { write: false, only: ['settings/_/first'] })
  expect(selected.output).toBe('settings/_/first\told\twould move')
  const missing = await run(fixture, { write: false, only: ['settings/_/missing'] })
  expect(missing).toEqual({
    code: 1,
    output: `settings/_/missing\t-\trefused: address is not listed by ${PLATFORM_SLUG} record doc-owners`,
  })
})

test('write moves every reported row and a repeat moves none', async () => {
  const fixture = repairFixture()
  const first = await run(fixture, { write: true })
  expect(first.code).toBe(0)
  expect(first.output).toContain('pre-move list:')
  expect(first.output).toContain('settings/_/first\told\tmoved')
  expect(first.output).toContain(`run: ${PLATFORM_SLUG} record sync`)
  expect(fixture.spaces.get(personal)?.filter((row) => row.deletedAt == null)).toHaveLength(2)
  expect(fixture.spaces.get(legacy)?.filter((row) => row.deletedAt != null)).toHaveLength(2)

  const repeat = await run(fixture, { write: true })
  expect(repeat).toEqual({ code: 0, output: `run: ${PLATFORM_SLUG} record sync` })
  expect(fixture.calls).toEqual({ put: 2, delete: 2 })
})

test('a project-less personal-space row is never repaired', async () => {
  const personalRow = hostedRow(personalAddress, { id: 'personal-existing' })
  const fixture = repairFixture([hostedRow(firstAddress)], [personalRow])

  const dry = await run(fixture, { write: false })
  expect(dry).toEqual({ code: 0, output: 'settings/_/first\told\twould move' })
  expect(dry.output).not.toContain('settings/_/personal')
  expect(fixture.calls).toEqual({ put: 0, delete: 0 })

  const write = await run(fixture, { write: true })
  expect(write.code).toBe(0)
  expect(write.output).not.toContain('settings/_/personal')
  expect(personalRow.deletedAt).toBeNull()
  expect(fixture.calls).toEqual({ put: 1, delete: 1 })
})

test('different personal content is refused while an identical copy completes the delete', async () => {
  const different = repairFixture([hostedRow(firstAddress)])
  different.spaces.get(personal)?.push(hostedRow(firstAddress, { id: 'personal', body: 'other' }))
  const refused = await run(different, { write: true })
  expect(refused.code).toBe(1)
  expect(refused.output).toContain(
    'settings/_/first\told\trefused: already exists in the personal space with different content',
  )
  expect(different.calls).toEqual({ put: 0, delete: 0 })

  const identical = repairFixture([hostedRow(firstAddress)])
  identical.spaces.get(personal)?.push(hostedRow(firstAddress, { id: 'personal' }))
  const completed = await run(identical, { write: true })
  expect(completed.code).toBe(0)
  expect(completed.output).toContain('settings/_/first\told\talready moved')
  expect(identical.calls).toEqual({ put: 0, delete: 1 })
})

test('unsafe relationships are refused by address', async () => {
  const child = hostedRow(
    { scope: firstAddress.scope, subject: null, owner: null, slug: 'child' },
    { id: 'child', parentId: 'first-source' },
  )
  const fixture = repairFixture([
    hostedRow(firstAddress),
    child,
    hostedRow(secondAddress, { relatedSubjects: [{ id: 'subject' }] }),
  ])
  const result = await run(fixture, { write: false })
  expect(result.code).toBe(1)
  expect(result.output).toContain('settings/_/first\told\trefused: source has live children')
  expect(result.output).toContain('settings/_/child\told\trefused: source has a parent')
  expect(result.output).toContain('canon/_/second\told\trefused: source has related subjects')
})

test('a stale delete reports the partial move and a rerun completes it', async () => {
  const fixture = repairFixture([hostedRow(firstAddress)])
  fixture.failNextDelete()
  const partial = await run(fixture, { write: true })
  expect(partial.code).toBe(1)
  expect(partial.output).toContain(
    'settings/_/first\told\tcopy exists, source still live; run the same command again',
  )
  const completed = await run(fixture, { write: true })
  expect(completed.code).toBe(0)
  expect(completed.output).toContain('settings/_/first\told\talready moved')
  expect(fixture.calls).toEqual({ put: 1, delete: 2 })
})

test('an unreadable space is named and fails without reading identity', async () => {
  const fixture = repairFixture()
  fixture.dependencies.gather = async () => ({
    hosted: [{ spaceId: legacy, slug: 'old', personal: false, failure: 'forbidden' }],
    localDocs: 0,
    localChanges: [],
    localUndetermined: [],
  })
  fixture.dependencies.apiClient.whoami = async () => {
    throw new Error('identity must not be read')
  }
  expect(await run(fixture, { write: false })).toEqual({
    code: 1,
    output: 'old\told\trefused: space could not be read — forbidden',
  })
})
