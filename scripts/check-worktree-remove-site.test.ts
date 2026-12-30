import { expect, test } from 'bun:test'
import { checkWorktreeRemoveSites } from './check-worktree-remove-site.ts'

test('only the directory removal service may call git worktree remove', () => {
  const messages: string[] = []
  const reporter = {
    error: (message: string) => messages.push(message),
    log: (message: string) => messages.push(message),
  }
  const allowed = {
    'orchestrator/src/worktree/worktree-directory-removal.ts': "git(['worktree', 'remove', path])",
    'scripts/example.test.ts': "git(['worktree', 'remove', path])",
  }
  expect(checkWorktreeRemoveSites(allowed, reporter)).toBe(true)
  expect(messages[0]).toMatch(/\d+\.\dms/)
  expect(
    checkWorktreeRemoveSites(
      {
        ...allowed,
        'orchestrator/src/example.ts':
          "git(['worktree', 'remove', path])\nspawn(['git', '-C', repo, 'worktree', 'remove', path])",
      },
      reporter,
    ),
  ).toBe(false)
  expect(messages.slice(1)).toEqual([
    expect.stringContaining('example.ts:1: raw git worktree remove; use removeWorktreeDirectory'),
    expect.stringContaining('example.ts:2: raw git worktree remove; use removeWorktreeDirectory'),
  ])
})
