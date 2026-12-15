import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startBoundedSync } from './bounded-process.ts'
import { forkPoint, isAncestor, type LineageGitRunner } from './lineage-git.ts'

const runner: LineageGitRunner = (cwd, args) => {
  const result = startBoundedSync(['git', ...args], { budget: 'git-plumbing', cwd })
  return {
    exitCode: result.exitCode,
    output: [result.stdout.toString(), result.stderr.toString()].filter(Boolean).join('').trim(),
  }
}

function git(cwd: string, ...args: string[]): string {
  const result = runner(cwd, args)
  if (result.exitCode !== 0) throw new Error(result.output)
  return result.output
}

function repository(name: string): string {
  const cwd = mkdtempSync(join(tmpdir(), `${name}-`))
  git(cwd, 'init', '-b', 'main')
  git(cwd, 'config', 'user.email', 'fixture@example.test')
  git(cwd, 'config', 'user.name', 'Fixture')
  writeFileSync(join(cwd, 'base'), 'base\n')
  git(cwd, 'add', 'base')
  git(cwd, 'commit', '-m', 'base')
  return cwd
}

test('shared lineage primitives distinguish a missing object from no ancestry', () => {
  const cwd = repository('shared-lineage-missing')
  try {
    const commit = git(cwd, 'rev-parse', 'HEAD')
    rmSync(join(cwd, '.git', 'objects', commit.slice(0, 2), commit.slice(2)))
    expect(isAncestor(cwd, commit, 'main', runner)).toMatchObject({
      kind: 'cannot-tell',
      establishingCommand: 'git fetch --all --prune',
    })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('shared lineage primitives preserve unrelated histories as known answers', () => {
  const cwd = repository('shared-lineage-unrelated')
  try {
    const main = git(cwd, 'rev-parse', 'main')
    git(cwd, 'switch', '--orphan', 'topic')
    writeFileSync(join(cwd, 'topic'), 'topic\n')
    git(cwd, 'add', 'topic')
    git(cwd, 'commit', '-m', 'topic')
    const topic = git(cwd, 'rev-parse', 'topic')
    expect(isAncestor(cwd, topic, main, runner)).toEqual({ kind: 'no' })
    expect(forkPoint(cwd, topic, main, runner)).toEqual({ kind: 'unrelated' })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
