import { afterAll, beforeAll, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnFixtureSync } from '../../test/fixtures/spawn.ts'

const BUILT = fileURLToPath(new URL('../../../shared/commit-shape.standalone.mjs', import.meta.url))
let root: string

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'shape-standalone-'))
  const viewed = {
    title: 'no key',
    body: '',
    headRefName: 'h',
    baseRefName: 'main',
    author: { login: 'someone' },
  }
  // A stand-in `gh` that records its arguments and answers with a refused pull request.
  writeFileSync(
    join(root, 'gh'),
    `#!/bin/sh\necho "$@" > '${join(root, 'asked')}'\necho '${JSON.stringify(viewed)}'\n`,
  )
  chmodSync(join(root, 'gh'), 0o755)
})

afterAll(() => rmSync(root, { recursive: true, force: true }))

function run(args: string[], env: Record<string, string> = {}) {
  const result = spawnFixtureSync(['node', BUILT, ...args], {
    cwd: root,
    env: { PATH: `${root}${delimiter}${process.env.PATH}`, GIT_AUTHOR_NAME: 'Fixture', ...env },
  })
  return { code: result.exitCode, out: `${result.stdout}${result.stderr}` }
}

function file(name: string, text: string): string {
  const path = join(root, name)
  writeFileSync(path, text)
  return path
}

test('the built file passes and refuses a commit message under node, offering no override', () => {
  expect(run(['--message', file('good', 'DEV-1 fine\n# a comment\n')]).code).toBe(0)
  const refused = run(['--message', file('bad', 'no key.\n')])
  expect(refused.code).toBe(3)
  expect(refused.out).toContain('refusal: commit.subject-shape')
  expect(refused.out.split('Writing a commit or pull request')).toHaveLength(2)
  expect(refused.out).not.toContain('--override')
})

test.each([
  ['pull_request', { number: 12, pull_request: { number: 12 } }],
  ['merge_group', { merge_group: { head_ref: 'refs/heads/gh-readonly-queue/main/pr-12-0af3' } }],
])('--ci reads the pull request a %s event names', (name, event) => {
  const ran = run(['--ci'], {
    GITHUB_EVENT_NAME: name,
    GITHUB_EVENT_PATH: file(name, JSON.stringify(event)),
  })
  expect(ran.code).toBe(3)
  expect(ran.out).toContain('refusal: pull-request.title-shape')
  expect(readFileSync(join(root, 'asked'), 'utf8')).toStartWith('pr view 12 --json')
  rmSync(join(root, 'asked'))
})

test('--ci skips another event and fails visibly when the text cannot be read', () => {
  expect(run(['--ci'], { GITHUB_EVENT_NAME: 'push' }).code).toBe(0)
  const unread = run(['--ci'], {
    GITHUB_EVENT_NAME: 'merge_group',
    GITHUB_EVENT_PATH: file('no-number', '{}'),
  })
  expect(unread.code).toBe(1)
  expect(unread.out).toContain('names no pull request number')
})
