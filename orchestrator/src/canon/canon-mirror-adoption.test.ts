import { expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { git } from '../../test/fixtures/offline-branch-landing.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { sweepRuns } from '../cleanup/cleanup-sweep.ts'
import { db } from '../database/db.ts'
import { attributeWorktree } from '../worktree/worktree-create.ts'
import { mirrorRepositoryCanon } from './canon-mirror.ts'
import {
  mirrorFixturePort,
  mirrorRepository,
  registerManagedMirror,
} from './canon-mirror-ownership.fixture.ts'

const branch = 'DEV-1002-canon-mirror'

async function interruptedMirror(
  repo: string,
  project: string,
  state: 'locked' | 'marked' | 'foreign' | 'legacy',
) {
  await registerManagedMirror(repo, project)
  writeFileSync(join(repo, 'tracked.txt'), 'Landing commit.\n')
  git(repo, 'add', 'tracked.txt')
  git(repo, 'commit', '-m', 'Track the landing file')
  git(repo, 'remote', 'add', 'origin', repo)
  const id = addRun({ agent: '(architect)', job: 'canon-mirror', status: 'stale' })
  const path = join(repo, '.claude', 'worktrees', 'canon-mirror')
  const base = git(repo, 'rev-parse', 'HEAD')
  const legacy = state === 'legacy' ? branch : null
  db()
    .query(`UPDATE run SET cwd=?, worktree=?, repo=?, launch_key='DEV-1002', branch=?,
    base_commit=?, worktree_source='git', evidence_excluded='canon mirror test',
    project_record_id=(SELECT record_id FROM project WHERE name=?) WHERE record_id=?`)
    .run(repo, path, project, legacy, base, project, id)
  mkdirSync(dirname(path), { recursive: true })
  if (legacy) git(repo, 'worktree', 'add', '-b', branch, path, base)
  else
    git(
      repo,
      'worktree',
      'add',
      '--detach',
      '--lock',
      '--reason',
      `${PLATFORM_SLUG} canon-mirror ${state === 'foreign' ? 'another-run' : id}`,
      path,
      base,
    )
  if (state === 'marked' || legacy) {
    attributeWorktree({ path, branch: legacy ?? '', base, repoRoot: repo, source: 'git' }, id)
    if (!legacy) git(repo, 'worktree', 'unlock', path)
  }
  return path
}

function nextMirror(repo: string, project: string) {
  return mirrorRepositoryCanon({
    project,
    dryRun: false,
    port: mirrorFixturePort(repo),
    noteFailure: async () => {},
  })
}

async function sweep(project: string): Promise<string> {
  const actualSpawn = Bun.spawnSync.bind(Bun)
  const docker = spyOn(Bun, 'spawnSync').mockImplementation(((argv: string[], options) => {
    if (argv[0] === 'docker' && ['ps', 'volume', 'network', 'images'].includes(argv[1] ?? ''))
      return { exitCode: 0, success: true, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }
    return actualSpawn(argv, options)
  }) as typeof Bun.spawnSync)
  const lines: string[] = []
  try {
    await sweepRuns(
      {
        project,
        dryRun: false,
        force: false,
        verbose: true,
        presentation: {
          log: (...values) => lines.push(values.join(' ')),
          error: (...values) => lines.push(values.join(' ')),
          setExitCode: () => {},
          keptBranchLine: () => '',
        },
      },
      {
        observeGrokTrustHeadings: () => ({ succeeded: true, headings: [] }),
        grokTrustPathFromHeading: () => null,
        hubTaskReader: async () => [],
      },
    )
    return lines.join('\n')
  } finally {
    docker.mockRestore()
  }
}

test.each([
  ['locked', 'next mirror'],
  ['locked', 'sweep'],
  ['marked', 'next mirror'],
  ['marked', 'sweep'],
  ['legacy', 'next mirror'],
  ['legacy', 'sweep'],
] as const)('a %s leftover is released by %s', async (state, recovery) => {
  const project = 'cm-adopt'
  const repo = mirrorRepository(project)
  try {
    const path = await interruptedMirror(repo, project, state)
    if (state === 'marked' && recovery === 'next mirror') {
      writeFileSync(join(path, 'tracked.txt'), 'Interrupted tracked hydration.\n')
      writeFileSync(join(path, 'uncommitted.txt'), 'Interrupted hydration.\n')
    }
    if (recovery === 'sweep') expect(await sweep(project)).toMatch(/reclaimed [0-9a-f]{8}-/g)
    else
      expect((await nextMirror(repo, project))[0]).toMatchObject({
        failed: false,
        text: expect.stringContaining('PR opened'),
      })
    expect(existsSync(path)).toBe(false)
    if (state === 'legacy') expect(git(repo, 'branch', '--list', branch)).toContain(branch)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('sweep keeps a dirty marked checkout intact and the next mirror releases it', async () => {
  const project = 'cm-dirty-sweep'
  const repo = mirrorRepository(project)
  try {
    const path = await interruptedMirror(repo, project, 'marked')
    const tracked = join(path, 'tracked.txt')
    const untracked = join(path, 'uncommitted.txt')
    writeFileSync(tracked, 'Staged edit.\n')
    git(path, 'add', 'tracked.txt')
    writeFileSync(tracked, 'Unsaved edit.\n')
    writeFileSync(untracked, 'Untracked recovery work.\n')
    const registration = git(repo, 'worktree', 'list', '--porcelain')
    const holder = Bun.spawn(['sleep', '60'], { cwd: path })
    try {
      const result = await sweep(project)
      expect(existsSync(path)).toBe(true)
      expect(readFileSync(tracked, 'utf8')).toBe('Unsaved edit.\n')
      expect(git(path, 'show', ':tracked.txt')).toBe('Staged edit.')
      expect(readFileSync(untracked, 'utf8')).toBe('Untracked recovery work.\n')
      expect(git(repo, 'worktree', 'list', '--porcelain')).toBe(registration)
      expect(result).toContain('has uncommitted or untracked changes')
    } finally {
      holder.kill()
      await holder.exited
    }

    expect((await nextMirror(repo, project))[0]).toMatchObject({
      failed: false,
      text: expect.stringContaining('PR opened'),
    })
    expect(existsSync(path)).toBe(false)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
}, 15_000)

test('both recovery paths report and keep an unrelated creation lock', async () => {
  const project = 'cm-foreign-lock'
  const repo = mirrorRepository(project)
  try {
    const path = await interruptedMirror(repo, project, 'foreign')
    expect((await nextMirror(repo, project))[0]?.text).toContain('expected Git lock reason')
    expect(await sweep(project)).toContain('expected Git lock reason')
    expect(git(repo, 'worktree', 'list', '--porcelain')).toContain('another-run')
    expect(existsSync(path)).toBe(true)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test.each(['next mirror', 'sweep'] as const)(
  '%s keeps a marked checkout with a missing Git link and leaves the enclosing checkout untouched',
  async (recovery) => {
    const project = 'cm-missing-git-link'
    const repo = mirrorRepository(project)
    try {
      const path = await interruptedMirror(repo, project, 'marked')
      rmSync(join(path, '.git'))
      const tracked = join(repo, 'tracked.txt')
      const edit = 'Unsaved project edit.\n'
      writeFileSync(tracked, edit)

      const outcome =
        recovery === 'sweep' ? await sweep(project) : (await nextMirror(repo, project))[0]?.text
      expect(existsSync(path)).toBe(true)
      expect(readFileSync(tracked, 'utf8')).toBe(edit)
      expect(outcome).toContain('does not resolve to its registered repository and checkout root')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  },
)

test('sweep keeps an unpushed detached tip until a remote-tracking ref reaches it', async () => {
  const project = 'cm-unpushed'
  const repo = mirrorRepository(project)
  try {
    const path = await interruptedMirror(repo, project, 'marked')
    git(path, 'commit', '--allow-empty', '-m', 'Interrupted canon')
    expect(await sweep(project)).toContain('it has 1 unpushed commit')
    expect(existsSync(path)).toBe(true)
    git(repo, 'update-ref', `refs/remotes/origin/${branch}`, git(path, 'rev-parse', 'HEAD'))
    expect(await sweep(project)).toMatch(/reclaimed [0-9a-f]{8}-/g)
    expect(existsSync(path)).toBe(false)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
