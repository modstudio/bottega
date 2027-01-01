import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { viewedPullRequestText } from '../../../shared/commit-shape.ts'
import { spawnFixtureGitSync } from '../../test/fixtures/spawn.ts'
import { checkShape, SHAPE_REFUSED_EXIT_CODE } from './check-shape.ts'

test('the shape check exits 3 for a refused message or range and names the branch pass', async () => {
  const root = mkdtempSync(join(tmpdir(), 'check-shape-'))
  const errors: string[] = []
  const report = spyOn(console, 'error').mockImplementation((value) => {
    errors.push(String(value))
  })
  const git = (...args: string[]) => spawnFixtureGitSync(args, { cwd: root })
  try {
    git('init', '-q', '-b', 'DEV-1-shape')
    git('config', 'user.name', 'Fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    git('commit', '-q', '--allow-empty', '-m', 'DEV-1 base')
    git('commit', '-q', '--allow-empty', '-m', 'no key')
    const message = join(root, 'message')
    writeFileSync(message, 'DEV-1 fine\n# comment\n')
    expect(await checkShape({ message }, root)).toBe(0)
    writeFileSync(message, 'DEV-1 ends in a period.\n')
    expect(await checkShape({ message }, root)).toBe(SHAPE_REFUSED_EXIT_CODE)
    expect(await checkShape({ range: 'HEAD~1..HEAD' }, root)).toBe(SHAPE_REFUSED_EXIT_CODE)
    expect(errors.join('\n')).toContain('refusal: commit.subject-shape')
    expect(errors.join('\n')).toContain("--subject-id 'DEV-1-shape'")
    await expect(checkShape({}, root)).rejects.toThrow('exactly one of')
  } finally {
    report.mockRestore()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a pull request gh flags as a bot is read with a bot author', () => {
  const viewed = { title: 'Bump', body: '', headRefName: 'h', baseRefName: 'main' }
  expect(
    viewedPullRequestText({ ...viewed, author: { login: 'app/dependabot', is_bot: true } }).author,
  ).toBe('app/dependabot[bot]')
})
