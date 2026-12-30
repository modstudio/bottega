import { expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as bounded from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { git, worktreeListPorcelainZ } from '../git/git-environment.ts'
import {
  deletePendingRemovals,
  removalContainerArgs,
  removeWorktreeDirectory,
} from './worktree-directory-removal.ts'

function fixture(run: (input: { repoRoot: string; path: string; area: string }) => void) {
  const repoRoot = mkdtempSync(join(tmpdir(), 'directory-removal-'))
  const path = join(repoRoot, 'trees', 'orch-fixture')
  mkdirSync(dirname(path))
  try {
    git(['init', '-q'], repoRoot)
    git(
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '--allow-empty',
        '-qm',
        'initial',
      ],
      repoRoot,
    )
    git(['worktree', 'add', '--relative-paths', '--detach', path], repoRoot)
    run({ repoRoot, path, area: join(repoRoot, '.git', `${PLATFORM_SLUG}-removing`) })
  } finally {
    rmSync(repoRoot, { recursive: true, force: true })
  }
}

test('ordinary removal clears the directory and registration and allows reuse', () =>
  fixture((input) => {
    expect(
      removeWorktreeDirectory({ ...input, locked: 'refuse', requireClean: false }),
    ).toMatchObject({ ok: true, pending: null })
    expect(existsSync(input.path)).toBe(false)
    expect(worktreeListPorcelainZ(input.repoRoot)).not.toContain(input.path)
    expect(() => git(['worktree', 'add', '--detach', input.path], input.repoRoot)).not.toThrow()
  }))

test('locked refusal keeps the folder and override removes it', () =>
  fixture((input) => {
    git(['worktree', 'lock', '--reason', 'fixture', input.path], input.repoRoot)
    expect(
      removeWorktreeDirectory({ ...input, locked: 'refuse', requireClean: false }),
    ).toMatchObject({ ok: false, message: expect.stringContaining('locked') })
    expect(existsSync(input.path)).toBe(true)
    expect(
      removeWorktreeDirectory({ ...input, locked: 'override', requireClean: false }),
    ).toMatchObject({ ok: true, pending: null })
  }))

test('requireClean refuses dirty work and permits ignored files', () =>
  fixture((input) => {
    writeFileSync(join(input.path, 'residue'), 'keep')
    const options = { ...input, locked: 'refuse', requireClean: true } as const
    expect(removeWorktreeDirectory(options)).toMatchObject({ ok: false })
    expect(existsSync(join(input.path, 'residue'))).toBe(true)
    writeFileSync(join(input.repoRoot, '.git', 'info', 'exclude'), 'residue\n')
    expect(removeWorktreeDirectory(options)).toMatchObject({ ok: true, pending: null })
  }))

test('initialized submodules keep Git’s removal refusal', () =>
  fixture((input) => {
    const nested = join(input.path, 'module')
    git(
      ['-c', 'protocol.file.allow=always', 'submodule', 'add', input.repoRoot, nested],
      input.path,
    )
    git(
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '-qm',
        'submodule',
      ],
      input.path,
    )
    expect(git(['status', '--porcelain'], input.path)).toBe('')
    expect(
      removeWorktreeDirectory({ ...input, locked: 'refuse', requireClean: true }),
    ).toMatchObject({
      ok: false,
      message: expect.stringContaining(
        'working trees containing submodules cannot be moved or removed',
      ),
    })
    expect(existsSync(nested)).toBe(true)
  }))

test('a failed rename leaves the folder and record in place', () =>
  fixture((input) => {
    const parent = dirname(input.path)
    chmodSync(parent, 0o555)
    try {
      expect(
        removeWorktreeDirectory({ ...input, locked: 'refuse', requireClean: false }),
      ).toMatchObject({ ok: false, message: expect.stringMatching(/EACCES|EPERM/) })
      expect(existsSync(join(input.path, '.git'))).toBe(true)
      expect(worktreeListPorcelainZ(input.repoRoot)).toContain(input.path)
    } finally {
      chmodSync(parent, 0o755)
    }
  }))

test('a failed registration clear restores the renamed folder', () =>
  fixture((input) => {
    const stray = join(input.repoRoot, 'stray')
    mkdirSync(stray)
    writeFileSync(join(stray, 'keep'), 'work')
    expect(
      removeWorktreeDirectory({ ...input, path: stray, locked: 'refuse', requireClean: false }),
    ).toMatchObject({ ok: false })
    expect(existsSync(join(stray, 'keep'))).toBe(true)
  }))

test('pending retry skips young entries and dry run leaves old entries in place', () =>
  fixture((input) => {
    const young = join(input.area, 'young')
    const old = join(input.area, 'old')
    mkdirSync(young, { recursive: true })
    mkdirSync(old)
    const later = Date.now() + 11 * 60_000
    expect(deletePendingRemovals(input.repoRoot).deleted).toBe(0)
    expect(deletePendingRemovals(input.repoRoot, { dryRun: true, nowMs: later })).toMatchObject({
      deleted: 0,
      wouldDelete: [old, young],
    })
    expect(existsSync(old)).toBe(true)
    expect(existsSync(young)).toBe(true)
    expect(deletePendingRemovals(input.repoRoot, { nowMs: later }).deleted).toBe(2)
    expect(existsSync(old)).toBe(false)
  }))

test('Docker receives only the removal area mount and one validated entry', () => {
  expect(removalContainerArgs('/repo/.git/removing', 'tree')).toEqual([
    'docker',
    'run',
    '--rm',
    '--pull',
    'missing',
    '--network',
    'none',
    '--user',
    '0:0',
    '--entrypoint',
    'rm',
    '--mount',
    'type=bind,source=/repo/.git/removing,target=/removing',
    'alpine:3.22',
    '-rf',
    '--',
    '/removing/tree',
  ])
  for (const name of ['.', '..', 'sub/name', 'sub\\name']) {
    expect(() => removalContainerArgs('/repo/.git/removing', name)).toThrow()
  }
})

test('an undeletable folder frees the tree and reports pending deletion', () =>
  fixture((input) => {
    const directory = join(input.path, 'read-only')
    mkdirSync(directory)
    writeFileSync(join(directory, 'file'), 'content')
    chmodSync(directory, 0o555)
    const start = bounded.startBoundedSync
    const run = spyOn(bounded, 'startBoundedSync').mockImplementation((argv, options) =>
      argv[0] === 'docker'
        ? { exitCode: 1, stderr: 'Docker unavailable in fixture', stdout: '' }
        : start(argv, options),
    )
    let displaced: string | null = null
    try {
      const result = removeWorktreeDirectory({ ...input, locked: 'refuse', requireClean: false })
      if (result.ok) displaced = result.pending
      expect(result).toMatchObject({
        ok: true,
        pending: expect.stringContaining(input.area),
        reason: 'Docker unavailable in fixture',
      })
      expect(existsSync(input.path)).toBe(false)
      expect(worktreeListPorcelainZ(input.repoRoot)).not.toContain(input.path)
      git(['worktree', 'add', '--detach', input.path], input.repoRoot)
    } finally {
      run.mockRestore()
      const retained = displaced ? join(displaced, 'read-only') : directory
      if (existsSync(retained)) chmodSync(retained, 0o755)
    }
  }))

test('pending retry clears the relative registration of a tree locked for its own change', () =>
  fixture(({ repoRoot, path, area }) => {
    git(['worktree', 'lock', '--reason', `${PLATFORM_SLUG} fixture e1`, path], repoRoot)
    mkdirSync(area)
    const pending = join(area, 'interrupted')
    renameSync(path, pending)
    expect(worktreeListPorcelainZ(repoRoot)).toContain(path)
    const nowMs = Date.now() + 11 * 60_000
    expect(deletePendingRemovals(repoRoot, { nowMs })).toMatchObject({ deleted: 1, stayed: [] })
    expect(worktreeListPorcelainZ(repoRoot)).not.toContain(path)
    expect(existsSync(pending)).toBe(false)
  }))

test('pending retry marks a relative registration with a foreign lock as kept', () =>
  fixture(({ repoRoot, path, area }) => {
    const reason = `${PLATFORM_SLUG} another-change e1`
    git(['worktree', 'lock', '--reason', reason, path], repoRoot)
    writeFileSync(join(path, 'keep'), 'work')
    mkdirSync(area)
    const kept = join(area, 'kept-interrupted')
    const displaced = join(area, 'interrupted')
    renameSync(path, displaced)
    const nowMs = Date.now() + 11 * 60_000

    expect(deletePendingRemovals(repoRoot, { nowMs, dryRun: true })).toMatchObject({
      deleted: 0,
      stayed: [{ path: displaced, reason: expect.stringContaining(reason) }],
      wouldDelete: [],
    })
    expect(existsSync(displaced)).toBe(true)
    expect(deletePendingRemovals(repoRoot, { nowMs })).toMatchObject({
      deleted: 0,
      stayed: [{ path: kept, reason: expect.stringContaining(reason) }],
    })
    expect(worktreeListPorcelainZ(repoRoot)).toContain(path)
    expect(fs.readFileSync(join(kept, 'keep'), 'utf8')).toBe('work')
  }))

test('a refused removal with a failed restore stays kept across sweeps', () =>
  fixture(({ repoRoot, path, area }) => {
    writeFileSync(join(path, 'keep'), 'uncommitted work')
    const renameOriginal = fs.renameSync
    const rename = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === path) throw new Error('fixture restore failed')
      if (from === path) git(['worktree', 'lock', '--reason', 'concurrent lock', path], repoRoot)
      renameOriginal(from, to)
    })
    try {
      const removal = removeWorktreeDirectory({
        repoRoot,
        path,
        locked: 'refuse',
        requireClean: false,
      })
      const [entry] = fs.readdirSync(area)
      expect(entry).toStartWith('kept-')
      const kept = join(area, entry!)
      expect(removal).toMatchObject({
        ok: false,
        message: expect.stringContaining(kept),
      })
      expect(existsSync(path)).toBe(false)
      expect(worktreeListPorcelainZ(repoRoot)).toContain(path)
      // Once kept, removing the lock alone does not give the sweep permission to delete.
      git(['worktree', 'unlock', path], repoRoot)
      const nowMs = Date.now() + 11 * 60_000
      for (const dryRun of [true, false]) {
        expect(deletePendingRemovals(repoRoot, { nowMs, dryRun })).toMatchObject({
          deleted: 0,
          stayed: [{ path: kept, reason: expect.stringMatching(/removal was refused.*decision/) }],
          wouldDelete: [],
        })
        expect(worktreeListPorcelainZ(repoRoot)).toContain(path)
        expect(fs.readFileSync(join(kept, 'keep'), 'utf8')).toBe('uncommitted work')
      }
    } finally {
      rename.mockRestore()
    }
  }))

test('a cross-device rename falls back to Git with lock override', () =>
  fixture((input) => {
    git(['worktree', 'lock', '--reason', 'fixture', input.path], input.repoRoot)
    const rename = spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' })
    })
    try {
      expect(
        removeWorktreeDirectory({ ...input, locked: 'override', requireClean: false }),
      ).toMatchObject({ ok: true, pending: null })
      expect(existsSync(input.path)).toBe(false)
      expect(worktreeListPorcelainZ(input.repoRoot)).not.toContain(input.path)
    } finally {
      rename.mockRestore()
    }
  }))
