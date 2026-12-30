import { expect, test } from 'bun:test'
import { checkGitWorktreeAddSites, scanGitWorktreeAddSites } from './check-git-worktree-add-site.ts'

const builder = 'orchestrator/src/recipe/tracked-worktree-add.ts'
const probe = 'orchestrator/src/sandbox/confinement-filesystem-probe.ts'

test('git worktree add is allowed only in the argv builder and confinement fixture', () => {
  expect(
    scanGitWorktreeAddSites({
      'orchestrator/src/example.ts': [
        `git(['worktree', 'add', path])`,
        `spawn(['git', '-C', repo, "worktree", "add", path])`,
        `git([`,
        `  'worktree',`,
        `  'add',`,
        `  path,`,
        `])`,
        `git(['worktree', 'remove', path])`,
      ].join('\n'),
      'orchestrator/src/example.test.ts': `git(['worktree', 'add', path])`,
      [builder]: [
        `function buildTrackedWorktreeAddArgv() { return ['worktree', 'add', path] }`,
        `function other() { return ['worktree', 'add', path] }`,
      ].join('\n'),
      [probe]: `function initializeProbeGitFixture() { git(['worktree', 'add', path]) }`,
    }),
  ).toEqual({
    findings: [
      { file: 'orchestrator/src/example.ts', line: 1 },
      { file: 'orchestrator/src/example.ts', line: 2 },
      { file: 'orchestrator/src/example.ts', line: 3 },
      { file: builder, line: 2 },
    ],
    filesScanned: 3,
    exemptSites: 2,
  })
})

test('an unlisted command fails the check and names the creation remedy', () => {
  const errors: string[] = []
  expect(
    checkGitWorktreeAddSites(
      { 'scripts/example.ts': `git(['worktree', 'add', path])` },
      { log: () => undefined, error: (message) => errors.push(message) },
    ),
  ).toBe(false)
  expect(errors).toEqual([
    expect.stringContaining(
      'scripts/example.ts:1: raw git worktree add; use buildTrackedWorktreeAddArgv',
    ),
  ])
})
