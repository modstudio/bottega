import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startBoundedSync } from '../../shared/bounded-process.ts'
import { declareFixtureProjectSpace } from '../test/fixture-project-space.ts'
import { noteHostedFetch, resetNoteHostedChanges } from '../test/note-hosted-fetch.ts'
import { resetFixtureStore } from '../test/run-fixtures.ts'
import { writeTransaction } from './db.ts'
import { type NoteAnchor, staleNotes } from './note.ts'
import { getNote } from './note-read.ts'

const scratch = mkdtempSync(join(tmpdir(), 'hub-note-lineage-'))
beforeAll(resetFixtureStore)
beforeEach(resetNoteHostedChanges)
const workshop = declareFixtureProjectSpace('workshop', 'workshop')
afterAll(resetFixtureStore)
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const hosted = { baseUrl: 'https://hub.example.test', token: 'test', fetch: noteHostedFetch }

function fixtureGit(cwd: string, ...args: string[]): string {
  const result = startBoundedSync(['git', ...args], { budget: 'git-plumbing', cwd })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  return result.stdout.toString().trim()
}

function noteRepository(name: string): string {
  const cwd = join(scratch, name)
  mkdirSync(cwd)
  fixtureGit(cwd, 'init', '-b', 'main')
  fixtureGit(cwd, 'config', 'user.email', 'fixture@example.test')
  fixtureGit(cwd, 'config', 'user.name', 'Fixture')
  writeFileSync(join(cwd, 'base'), 'base\n')
  fixtureGit(cwd, 'add', 'base')
  fixtureGit(cwd, 'commit', '-m', 'base')
  return cwd
}

let fixtureNoteNumber = 9500
function insertBranchNote(branch: string): string {
  const recordId = crypto.randomUUID()
  const anchor: NoteAnchor = {
    cwd: '/fixtures/repos/workshop',
    project: 'workshop',
    files: [],
    run_record_id: null,
    branch,
    commit: null,
    session_id: null,
  }
  writeTransaction((conn) =>
    conn
      .query(
        `INSERT INTO note(record_id,number,project,text,anchors,sightings,created_at,last_seen_at)
         VALUES (?,?,'workshop',?,?,2,?,?)`,
      )
      .run(
        recordId,
        fixtureNoteNumber++,
        `branch fixture ${recordId}`,
        JSON.stringify([anchor]),
        new Date().toISOString(),
        new Date().toISOString(),
      ),
  )
  return recordId
}

async function withWorkshopRepository<T>(cwd: string, action: () => Promise<T>): Promise<T> {
  const project = workshop()
  const previousPath = project.path
  const previousTrunk = project.settings.trunk
  project.path = cwd
  project.settings.trunk = 'main'
  try {
    return await action()
  } finally {
    project.path = previousPath
    project.settings.trunk = previousTrunk
  }
}

describe('note staleness lineage', () => {
  test('reports a missing branch object as an unknown landing', async () => {
    const cwd = noteRepository('missing-branch-object')
    fixtureGit(cwd, 'switch', '-c', 'topic')
    writeFileSync(join(cwd, 'topic'), 'topic\n')
    fixtureGit(cwd, 'add', 'topic')
    fixtureGit(cwd, 'commit', '-m', 'topic')
    fixtureGit(cwd, 'switch', 'main')
    fixtureGit(cwd, 'merge', '--ff-only', 'topic')
    writeFileSync(join(cwd, 'main-one'), 'main one\n')
    fixtureGit(cwd, 'add', 'main-one')
    fixtureGit(cwd, 'commit', '-m', 'main one')
    const missing = fixtureGit(cwd, 'rev-parse', 'HEAD')
    writeFileSync(join(cwd, 'main-two'), 'main two\n')
    fixtureGit(cwd, 'add', 'main-two')
    fixtureGit(cwd, 'commit', '-m', 'main two')
    rmSync(join(cwd, '.git', 'objects', missing.slice(0, 2), missing.slice(2)))
    const id = insertBranchNote('topic')

    await withWorkshopRepository(cwd, async () => {
      const result = await staleNotes({
        runExists: async () => new Set(),
        now: () => new Date('2026-09-07T12:00:00.000Z'),
        hosted,
      })
      expect(result.reasons.find((row) => row.recordId === id)?.reason).toMatch(
        /branch landing is unknown for topic:[\s\S]*git merge-base --is-ancestor topic main failed[\s\S]*establish it with git fetch --all --prune/,
      )
      expect(await getNote(id, { baseUrl: '' })).toMatchObject({
        stale_at: null,
        stale_reason: expect.stringContaining('branch landing is unknown for topic'),
      })
    })
  })

  test('keeps unrelated branch histories as a known not-landed answer', async () => {
    const cwd = noteRepository('unrelated-branch-history')
    fixtureGit(cwd, 'switch', '--orphan', 'topic')
    writeFileSync(join(cwd, 'topic'), 'topic\n')
    fixtureGit(cwd, 'add', 'topic')
    fixtureGit(cwd, 'commit', '-m', 'topic')
    const id = insertBranchNote('topic')

    await withWorkshopRepository(cwd, async () => {
      const result = await staleNotes({
        runExists: async () => new Set(),
        now: () => new Date('2026-09-07T12:00:00.000Z'),
        hosted,
      })
      expect(result.reasons.some((row) => row.recordId === id)).toBeFalse()
      expect(await getNote(id, { baseUrl: '' })).toMatchObject({
        stale_at: null,
        stale_reason: null,
      })
    })
  })

  test('does not swallow an injected cannot-tell ancestry answer', async () => {
    const id = insertBranchNote('topic')
    const result = await staleNotes({
      runExists: async () => new Set(),
      git: () => 'present',
      ancestry: () => ({
        kind: 'cannot-tell',
        reason: 'git merge-base failed for a missing object',
        establishingCommand: 'git fetch --all --prune',
      }),
      now: () => new Date('2026-09-07T12:00:00.000Z'),
      hosted,
    })
    expect(result.reasons.find((row) => row.recordId === id)?.reason).toBe(
      'branch landing is unknown for topic: git merge-base failed for a missing object; establish it with git fetch --all --prune',
    )
  })
})
