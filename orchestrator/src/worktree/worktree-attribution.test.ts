import { describe, expect, test } from 'bun:test'
import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { runWorktreePath } from '../project/worktree-directory.ts'
import {
  classifyWorktreeDirty,
  extractWorktree,
  isUnmarkedBorrowedReaderClone,
  readerCloneCreator,
  type TreeOwnershipInput,
  treeOwnership,
} from './worktree-attribution.ts'
import { sharedReviewWorktreePath } from './worktree-readonly.ts'

function gitAt(path: string, args: string[]): void {
  const result = Bun.spawnSync(['git', '-C', path, ...args], { stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim() || 'git failed')
}

test('extracts a rendered config path ignored by a linked worktree shared exclude', () => {
  const root = mkdtempSync(join(tmpdir(), 'worktree-ignored-mcp-'))
  const main = join(root, 'main')
  const linked = join(root, 'linked')
  try {
    gitAt(root, ['init', main])
    writeFileSync(join(main, 'tracked.txt'), 'tracked\n')
    gitAt(main, ['add', 'tracked.txt'])
    gitAt(main, [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '-m',
      'initial',
    ])
    gitAt(main, ['worktree', 'add', '-b', 'fixture-linked', linked])
    appendFileSync(join(main, '.git', 'info', 'exclude'), 'opencode.json\n')
    writeFileSync(join(linked, 'opencode.json'), '{}\n')

    const extracted = extractWorktree(linked, null, join(root, 'runs'))

    expect(extracted.ok).toBe(true)
    if (!extracted.ok) return
    expect(extracted.record.untrackedCount).toBe(1)
    expect(existsSync(join(extracted.dest, 'untracked', 'opencode.json'))).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('isUnmarkedBorrowedReaderClone', () => {
  const runId = '01990000-0000-7000-8000-000000001960'
  const commit = '0123456789abcdef0123456789abcdef01234567'
  const reader = {
    path: runWorktreePath('/projects/alpha', runId),
    repoRoot: '/projects/alpha',
    borrowedSource: '/projects/alpha',
  }

  test('names the creator of every basename the reader-clone builders produce', () => {
    expect(readerCloneCreator(basename(reader.path))).toEqual({ kind: 'run', runId })
    expect(
      readerCloneCreator(basename(sharedReviewWorktreePath('/projects/alpha', commit))),
    ).toEqual({ kind: 'shared-review' })
  })

  test('accepts only a conventional direct child borrowing from this project', () => {
    expect(isUnmarkedBorrowedReaderClone(reader)).toBeTrue()
    expect(
      isUnmarkedBorrowedReaderClone({
        ...reader,
        path: sharedReviewWorktreePath('/projects/alpha', commit),
      }),
    ).toBeTrue()
    expect(
      isUnmarkedBorrowedReaderClone({ ...reader, path: '/projects/alpha/.claude/worktrees/other' }),
    ).toBeFalse()
    expect(
      isUnmarkedBorrowedReaderClone({
        ...reader,
        path: '/projects/alpha/.claude/worktrees/orch-42',
      }),
    ).toBeFalse()
    expect(
      isUnmarkedBorrowedReaderClone({
        ...reader,
        path: `/projects/alpha/.claude/worktrees/nested/orch-${runId}`,
      }),
    ).toBeFalse()
    expect(
      isUnmarkedBorrowedReaderClone({ ...reader, borrowedSource: '/projects/bravo' }),
    ).toBeFalse()
  })
})

const base: TreeOwnershipInput = {
  conversationRunIds: [
    '40000000-0000-4000-8000-000000000000',
    '41000000-0000-4000-8000-000000000000',
  ],
  treeSharerRunIds: [],
  repoRoot: '/projects/alpha',
  checkout: true,
  marker: { state: 'absent' },
}

describe('treeOwnership', () => {
  test('owns a marker naming any turn in the conversation', () => {
    expect(
      treeOwnership({
        ...base,
        marker: {
          state: 'present',
          runRecordId: '41000000-0000-4000-8000-000000000000',
          repoRoot: '/projects/alpha',
        },
      }),
    ).toBe('owned')
  })

  test('attaches a marker naming another run', () => {
    expect(
      treeOwnership({
        ...base,
        marker: {
          state: 'present',
          runRecordId: '42000000-0000-4000-8000-000000000000',
          repoRoot: '/projects/alpha',
        },
      }),
    ).toBe('attached')
  })

  test('owns a shared tree for a second recorded sharer only', () => {
    const creator = '42000000-0000-4000-8000-000000000000'
    expect(
      treeOwnership({
        ...base,
        treeSharerRunIds: [creator, '40000000-0000-4000-8000-000000000000'],
        marker: { state: 'present', runRecordId: creator, repoRoot: '/projects/alpha' },
      }),
    ).toBe('owned')
    expect(
      treeOwnership({
        ...base,
        treeSharerRunIds: [creator],
        marker: { state: 'present', runRecordId: creator, repoRoot: '/projects/alpha' },
      }),
    ).toBe('attached')
  })

  test('attaches a marker naming the conversation under another repository', () => {
    expect(
      treeOwnership({
        ...base,
        marker: {
          state: 'present',
          runRecordId: '40000000-0000-4000-8000-000000000000',
          repoRoot: '/projects/starship',
        },
      }),
    ).toBe('attached')
  })

  test('does not infer ownership from a legacy numeric directory name', () => {
    expect(treeOwnership(base)).toBe('attached')
  })

  test('keeps a checkout whose marker cannot be read', () => {
    expect(treeOwnership({ ...base, marker: { state: 'unreadable' } })).toBe('unknown')
  })
})

describe('classifyWorktreeDirty', () => {
  test('stderr warning with exit 0 is uninspectable — catches treating a permission warning as clean', () => {
    expect(
      classifyWorktreeDirty(
        0,
        '',
        "warning: could not open directory 'secret/': Permission denied\n",
      ),
    ).toEqual({
      dirty: true,
      detail:
        "could not inspect uncommitted or untracked work: warning: could not open directory 'secret/': Permission denied",
    })
  })

  test('clean status is not dirty — catches treating empty porcelain as dirty', () => {
    expect(classifyWorktreeDirty(0, '', '')).toEqual({
      dirty: false,
      detail: 'all work is committed',
    })
  })

  test('porcelain output is dirty — catches ignoring uncommitted or untracked lines', () => {
    expect(classifyWorktreeDirty(0, '?? untracked.txt\n', '')).toEqual({
      dirty: true,
      detail: 'has uncommitted or untracked changes',
    })
  })
})
