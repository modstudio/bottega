import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { dir } from '../../test/fixtures/store.ts'
import {
  archiveStrayWorktreeDirectory,
  inventoryStrayWorktreeDirectories,
  type StrayWorktreeDirectory,
} from './stray-worktree-inventory.ts'
import { archiveDirectoryByPath } from './worktree-directory-archive.ts'

const emptyDatabase = {
  query: () => ({ all: () => [] }),
} as unknown as Database

function strayFixture(name: string) {
  const projectPath = join(dir, name)
  const root = join(projectPath, '.claude', 'worktrees')
  mkdirSync(root, { recursive: true })
  expect(Bun.spawnSync(['git', 'init', '-q', projectPath]).exitCode).toBe(0)
  return { projectPath, root }
}

test('inventory preserves a pointer claim when its target disappears during resolution', () => {
  const projectPath = join(dir, 'stray-pointer-race')
  const root = join(projectPath, '.claude', 'worktrees')
  const candidate = join(root, 'claimed')
  mkdirSync(candidate, { recursive: true })
  const initialized = Bun.spawnSync(['git', 'init', '-q', projectPath])
  expect(initialized.exitCode).toBe(0)
  const database = {
    query: () => ({ all: () => [{ path: candidate }] }),
  } as unknown as Database

  try {
    const inventory = inventoryStrayWorktreeDirectories({
      project: { name: 'example', path: projectPath },
      database,
      canonicalizePointer: () => {
        throw new Error('pointer disappeared')
      },
    })
    expect(inventory.errors).toEqual([])
    expect(inventory.directories).toHaveLength(1)
    expect(inventory.directories[0]?.claimed).toBe(true)
    expect(inventory.directories[0]?.decision).toEqual({
      action: 'keep-claimed',
      owner: 'recorded worktree claim',
    })
  } finally {
    rmSync(projectPath, { recursive: true, force: true })
  }
})

test('archive refuses a destination escaped by a dot-segment project name', () => {
  const fixture = join(dir, 'stray-archive-escape')
  const root = join(fixture, 'project', '.claude', 'worktrees')
  const source = join(root, 'stray')
  const runsDirectory = join(fixture, 'state', 'orchestrator', 'runs')
  mkdirSync(source, { recursive: true })
  const directory: StrayWorktreeDirectory = {
    project: '../../outside',
    projectPath: join(fixture, 'project'),
    root,
    path: source,
    name: 'stray',
    modifiedMs: 0,
    ageMs: Number.MAX_SAFE_INTEGER,
    claimed: false,
    established: true,
    reason: null,
    decision: { action: 'archive' },
  }

  try {
    const result = archiveStrayWorktreeDirectory({
      directory,
      runsDirectory,
      now: new Date('2026-10-01T12:00:00.000Z'),
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('is not strictly inside')
    expect(existsSync(source)).toBe(true)
    expect(existsSync(join(fixture, 'state', 'archive', 'outside'))).toBe(false)
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})

test('archiving a directory that is a git checkout is a refusal, not a write failure', () => {
  const root = join(dir, 'archive-reason', 'worktrees')
  const candidate = join(root, 'checkout')
  mkdirSync(join(candidate, '.git'), { recursive: true })
  try {
    const result = archiveDirectoryByPath({
      project: 'archive-reason',
      projectPath: join(dir, 'archive-reason'),
      root,
      path: candidate,
      name: 'checkout',
      expectedKind: 'unregistered',
    })
    expect(result).toMatchObject({ ok: false, reason: 'refused' })
    expect(existsSync(candidate)).toBe(true)
  } finally {
    rmSync(join(dir, 'archive-reason'), { recursive: true, force: true })
  }
})

test.each([
  ['before expiry', 6 * 24 * 60 * 60 * 1000, 'keep-recent'],
  ['after expiry', 8 * 24 * 60 * 60 * 1000, 'archive'],
] as const)('a dead git pointer %s follows the seven-day window', (_label, ageMs, action) => {
  const fixture = strayFixture(`stray-dead-pointer-${action}`)
  const candidate = join(fixture.root, 'orch-01990000-0000-7000-8000-000000000001')
  mkdirSync(candidate)
  writeFileSync(join(candidate, '.git'), 'gitdir: /missing/gitdir\n')
  const nowMs = Date.parse('2026-12-24T12:00:00.000Z')
  const old = new Date(nowMs - ageMs)
  utimesSync(join(candidate, '.git'), old, old)
  utimesSync(candidate, old, old)
  try {
    const inventory = inventoryStrayWorktreeDirectories({
      project: { name: 'example', path: fixture.projectPath },
      database: emptyDatabase,
      nowMs,
    })
    expect(inventory.directories[0]?.decision.action).toBe(action)
    expect(inventory.directories[0]?.projectPath).toBe(fixture.projectPath)
  } finally {
    rmSync(fixture.projectPath, { recursive: true, force: true })
  }
})

test('an entry-limit directory still expires from the newest time observed', () => {
  const fixture = strayFixture('stray-entry-limit')
  const candidate = join(fixture.root, 'orch-01990000-0000-7000-8000-000000000002')
  mkdirSync(candidate)
  writeFileSync(join(candidate, '.git'), 'gitdir: /missing/gitdir\n')
  for (let index = 0; index <= 10_000; index += 1)
    writeFileSync(join(candidate, `entry-${index}`), '')
  const nowMs = Date.parse('2026-12-24T12:00:00.000Z')
  const old = new Date(nowMs - 8 * 24 * 60 * 60 * 1000)
  utimesSync(candidate, old, old)
  try {
    const inventory = inventoryStrayWorktreeDirectories({
      project: { name: 'example', path: fixture.projectPath },
      database: emptyDatabase,
      nowMs,
    })
    expect(inventory.directories[0]?.decision.action).toBe('archive')
  } finally {
    rmSync(fixture.projectPath, { recursive: true, force: true })
  }
})

test('a plain folder keeps the one-hour provisioning window', () => {
  const fixture = strayFixture('stray-plain-window')
  const candidate = join(fixture.root, 'plain')
  mkdirSync(candidate)
  const nowMs = Date.parse('2026-12-24T12:00:00.000Z')
  const recent = new Date(nowMs - 30 * 60 * 1000)
  utimesSync(candidate, recent, recent)
  try {
    const inventory = inventoryStrayWorktreeDirectories({
      project: { name: 'example', path: fixture.projectPath },
      database: emptyDatabase,
      nowMs,
    })
    expect(inventory.directories[0]?.decision.action).toBe('keep-recent')
    if (inventory.directories[0]?.decision.action === 'keep-recent')
      expect(inventory.directories[0].decision.expiresAt).toBe(
        new Date(recent.getTime() + 60 * 60 * 1000).toISOString(),
      )
  } finally {
    rmSync(fixture.projectPath, { recursive: true, force: true })
  }
})

test('a folder holding a symlink expires and archives the link without touching its target', () => {
  const fixture = strayFixture('stray-inner-symlink')
  const name = 'orch-01990000-0000-7000-8000-000000000003'
  const candidate = join(fixture.root, name)
  const target = join(fixture.projectPath, 'outside')
  mkdirSync(candidate)
  mkdirSync(target)
  writeFileSync(join(target, 'kept.txt'), 'kept')
  writeFileSync(join(candidate, '.git'), 'gitdir: /missing/gitdir\n')
  symlinkSync(target, join(candidate, 'link'))
  const nowMs = Date.now()
  const old = new Date(nowMs - 8 * 24 * 60 * 60 * 1000)
  utimesSync(join(candidate, '.git'), old, old)
  lutimesSync(join(candidate, 'link'), old, old)
  utimesSync(candidate, old, old)
  try {
    const directory = inventoryStrayWorktreeDirectories({
      project: { name: 'example', path: fixture.projectPath },
      database: emptyDatabase,
      nowMs,
    }).directories[0]
    expect(directory?.decision.action).toBe('archive')
    const archived = archiveStrayWorktreeDirectory({
      directory: directory as StrayWorktreeDirectory,
      runsDirectory: join(fixture.projectPath, 'state', 'runs'),
    })
    expect(archived.ok).toBe(true)
    if (!archived.ok) return
    expect(lstatSync(join(archived.destination, 'link')).isSymbolicLink()).toBe(true)
    expect(existsSync(join(target, 'kept.txt'))).toBe(true)
  } finally {
    rmSync(fixture.projectPath, { recursive: true, force: true })
  }
})
