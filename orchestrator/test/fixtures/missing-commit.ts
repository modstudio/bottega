import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnFixtureGitSync } from './spawn.ts'

export function missingCommitFixture(prefix: string): {
  repo: string
  missing: string
  head: string
  other: string
  cleanup(): void
} {
  const repo = mkdtempSync(join(tmpdir(), prefix))
  const git = (...args: string[]): string => {
    const result = spawnFixtureGitSync(args, { cwd: repo })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
    return result.stdout.toString().trim()
  }
  git('init', '--quiet', '-b', 'main')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  writeFileSync(join(repo, 'base.txt'), 'base\n')
  git('add', 'base.txt')
  git('commit', '--quiet', '-m', 'base')
  const missing = git('rev-parse', 'HEAD')
  writeFileSync(join(repo, 'head.txt'), 'head\n')
  git('add', 'head.txt')
  git('commit', '--quiet', '-m', 'head')
  const head = git('rev-parse', 'HEAD')
  git('switch', '--quiet', '-c', 'other', missing)
  writeFileSync(join(repo, 'other.txt'), 'other\n')
  git('add', 'other.txt')
  git('commit', '--quiet', '-m', 'other')
  const other = git('rev-parse', 'HEAD')
  git('switch', '--quiet', 'main')
  rmSync(join(repo, '.git', 'objects', missing.slice(0, 2), missing.slice(2)))
  return {
    repo,
    missing,
    head,
    other,
    cleanup: () => rmSync(repo, { recursive: true, force: true }),
  }
}

export function unrelatedCommitFixture(prefix: string): {
  repo: string
  head: string
  other: string
  cleanup(): void
} {
  const repo = mkdtempSync(join(tmpdir(), prefix))
  const git = (...args: string[]): string => {
    const result = spawnFixtureGitSync(args, { cwd: repo })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
    return result.stdout.toString().trim()
  }
  git('init', '--quiet', '-b', 'main')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  writeFileSync(join(repo, 'head.txt'), 'head\n')
  git('add', 'head.txt')
  git('commit', '--quiet', '-m', 'head')
  const head = git('rev-parse', 'HEAD')
  git('switch', '--quiet', '--orphan', 'other')
  writeFileSync(join(repo, 'other.txt'), 'other\n')
  git('add', 'other.txt')
  git('commit', '--quiet', '-m', 'other')
  const other = git('rev-parse', 'HEAD')
  git('switch', '--quiet', 'main')
  return { repo, head, other, cleanup: () => rmSync(repo, { recursive: true, force: true }) }
}

export function missingCommitOutsideHeadFixture(prefix: string): {
  repo: string
  missing: string
  head: string
  cleanup(): void
} {
  const repo = mkdtempSync(join(tmpdir(), prefix))
  const git = (...args: string[]): string => {
    const result = spawnFixtureGitSync(args, { cwd: repo })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
    return result.stdout.toString().trim()
  }
  git('init', '--quiet', '-b', 'main')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  writeFileSync(join(repo, 'base.txt'), 'base\n')
  git('add', 'base.txt')
  git('commit', '--quiet', '-m', 'base')
  const base = git('rev-parse', 'HEAD')
  writeFileSync(join(repo, 'head.txt'), 'head\n')
  git('add', 'head.txt')
  git('commit', '--quiet', '-m', 'head')
  const head = git('rev-parse', 'HEAD')
  git('switch', '--quiet', '-c', 'outside', base)
  writeFileSync(join(repo, 'outside.txt'), 'outside\n')
  git('add', 'outside.txt')
  git('commit', '--quiet', '-m', 'outside')
  const missing = git('rev-parse', 'HEAD')
  git('switch', '--quiet', 'main')
  git('update-ref', '-d', 'refs/heads/outside')
  rmSync(join(repo, '.git', 'objects', missing.slice(0, 2), missing.slice(2)))
  return {
    repo,
    missing,
    head,
    cleanup: () => rmSync(repo, { recursive: true, force: true }),
  }
}
