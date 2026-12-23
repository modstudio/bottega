import { describe, expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record/schema.ts'
import {
  installRecordApiClient,
  unusedBoardClientMethods,
  unusedIdentityAndSpaceClientMethods,
} from '../../test/fixtures/record-api.ts'
import { memorySpaceAgentClient } from '../../test/fixtures/record-api-space-agents.ts'
import { db } from '../database/db.ts'
import { upsertProject } from '../project/projects.ts'
import { personalRecordSpace } from '../project-space-cache.ts'
import type { RecordApiClient } from './record-api-client.ts'
import { unusedContextItemClientMethods } from './record-api-context-items.fixture.ts'
import type { RecordIdentity } from './record-auth.ts'
import { pullRecordCache, recordCacheSpaces } from './record-cache.ts'

// The active space is the project space; the personal space is a different one.
const identity: RecordIdentity = {
  user: { id: 'user-a', email: 'a@example.test' },
  activeSpaceId: 'space-alpha',
  personalSpaceId: 'space-personal',
  memberships: [
    { space_id: 'space-personal', name: 'Me', slug: 'me', role: 'owner', permission: 'write' },
    { space_id: 'space-alpha', name: 'Alpha', slug: 'alpha', role: 'member', permission: 'write' },
  ],
}

function hostedDoc(overrides: Record<string, unknown>) {
  return {
    id: newRecordId(),
    scope: 'global',
    subject: null,
    owner: null,
    slug: 'doc',
    title: 'Doc',
    body: 'body',
    delivery: 'demand',
    audiences: ['technical'],
    parentId: null,
    position: 0,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    deletedAt: null,
    ...overrides,
  }
}

type Listing = Record<string, Array<ReturnType<typeof hostedDoc>>>

function install(listing: Listing, seen: { docs: string[]; projects: string[] } = newSeen()) {
  const base = {
    ...unusedIdentityAndSpaceClientMethods(),
    ...unusedBoardClientMethods(),
    ...unusedContextItemClientMethods(),
    ...memorySpaceAgentClient(),
    whoami: async () => identity,
    listScores: async () => ({ items: [], nextCursor: null }),
    listProjectSubjects: async () => ({ items: [], nextCursor: null }),
    listChanges: async () => ({ reset: { cursor: 'owner-cursor', tables: [] } }),
    listDocs: async (_query: unknown, destination?: { destinationSpaceId?: string }) => {
      const space = destination?.destinationSpaceId ?? 'missing'
      seen.docs.push(space)
      return { items: listing[space] ?? [], nextCursor: null }
    },
    listProjects: async (destination?: { destinationSpaceId?: string }) => {
      seen.projects.push(destination?.destinationSpaceId ?? 'missing')
      return []
    },
  }
  installRecordApiClient(base as unknown as RecordApiClient)
}

const newSeen = () => ({ docs: [] as string[], projects: [] as string[] })

function registerAlpha(): void {
  upsertProject({
    recordId: newRecordId(),
    name: 'alpha',
    path: '/w/alpha',
    settings: { space: 'alpha' },
  })
}

const storedSpaces = (slug: string): Array<string | null> =>
  db()
    .query<{ space_id: string | null }, [string]>(
      'SELECT space_id FROM doc WHERE slug=? ORDER BY space_id',
    )
    .all(slug)
    .map((row) => row.space_id)

describe('doc pull ownership with a project space active', () => {
  test('adopts the user settings and canon from the personal space', async () => {
    registerAlpha()
    install({
      'space-personal': [
        hostedDoc({ scope: 'settings', owner: 'user-a', slug: 'machine' }),
        hostedDoc({ scope: 'canon', slug: 'personal-rule' }),
      ],
      'space-alpha': [
        hostedDoc({ scope: 'canon', subject: 'alpha', slug: 'project-rule' }),
        hostedDoc({ slug: 'legacy-in-alpha' }),
      ],
    })
    const result = await pullRecordCache(db())
    expect(result.docs).toBe(3)
    expect(storedSpaces('machine')).toEqual(['space-personal'])
    expect(storedSpaces('personal-rule')).toEqual(['space-personal'])
    expect(storedSpaces('project-rule')).toEqual(['space-alpha'])
    expect(storedSpaces('legacy-in-alpha')).toEqual([])
    expect(personalRecordSpace(db())).toBe('space-personal')
  })

  test('a doc of a project not registered on this machine is owned by the personal space', async () => {
    install({
      'space-personal': [hostedDoc({ scope: 'canon', subject: 'ghost', slug: 'ghost-rule' })],
      'space-alpha': [hostedDoc({ scope: 'canon', subject: 'ghost', slug: 'ghost-copy' })],
    })
    await pullRecordCache(db())
    expect(storedSpaces('ghost-rule')).toEqual(['space-personal'])
    expect(storedSpaces('ghost-copy')).toEqual([])
  })

  test('a registered project with no resolvable space owns nothing', async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'stray',
      path: '/w/stray',
      settings: { space: 'not-a-member' },
    })
    install({
      'space-personal': [hostedDoc({ scope: 'canon', subject: 'stray', slug: 'stray-rule' })],
    })
    await pullRecordCache(db())
    expect(storedSpaces('stray-rule')).toEqual([])
  })
})

describe('pull sets', () => {
  test('docs pull the personal space and project spaces; every other family pulls what it did', async () => {
    registerAlpha()
    const cache = recordCacheSpaces(identity, db())
    expect(cache.spaces).toEqual(['space-alpha'])
    expect(cache.docSpaces.sort()).toEqual(['space-alpha', 'space-personal'])
    const seen = newSeen()
    install({}, seen)
    await pullRecordCache(db())
    expect([...new Set(seen.docs)].sort()).toEqual(['space-alpha', 'space-personal'])
    expect(seen.projects).not.toContain('space-personal')
    expect(seen.projects).toContain('space-alpha')
  })
})

describe('one address in two spaces', () => {
  test('a pull stores the owner row beside a legacy row and a read prefers the owner', async () => {
    const legacy = newRecordId()
    db()
      .query(
        `INSERT INTO doc (scope,subject,slug,title,body,delivery,audiences,created_at,updated_at,record_id,space_id)
         VALUES ('global',NULL,'shared','Legacy','legacy','demand','["technical"]','a','a',?,'space-alpha')`,
      )
      .run(legacy)
    install({ 'space-personal': [hostedDoc({ slug: 'shared', title: 'Personal', body: 'mine' })] })
    await pullRecordCache(db())
    expect(storedSpaces('shared')).toEqual(['space-alpha', 'space-personal'])
    expect(
      db()
        .query('SELECT title FROM doc WHERE slug=? AND space_id=?')
        .get('shared', 'space-personal'),
    ).toEqual({ title: 'Personal' })
  })

  test('a pull leaves a legacy project-less row in a non-personal space untouched and readable', async () => {
    const legacy = newRecordId()
    db()
      .query(
        `INSERT INTO doc (scope,subject,slug,title,body,delivery,audiences,created_at,updated_at,record_id,space_id)
         VALUES ('global',NULL,'legacy-only','Legacy','legacy body','demand','["technical"]','a','a',?,'space-alpha')`,
      )
      .run(legacy)
    const before = db().query('SELECT * FROM doc WHERE record_id=?').get(legacy)
    install({ 'space-personal': [hostedDoc({ slug: 'other' })], 'space-alpha': [] })
    await pullRecordCache(db())
    expect(db().query('SELECT * FROM doc WHERE record_id=?').get(legacy)).toEqual(before)
  })
})
