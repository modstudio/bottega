import { expect, test } from 'bun:test'
import {
  commitMessageText,
  commitShapeViolations,
  isReleasePullRequest,
  pullRequestShapeViolations,
  renderShapeRefusals,
} from './commit-shape.ts'

const codes = (found: { code: string }[]) => found.map((one) => one.code)
const subject = (length: number) => 'DEV-1 '.padEnd(length, 'x')
const body = (changed = '- one', extra = '') =>
  `## Why\nbecause\n\n## What changed\n${changed}\n\n## Checks\nran them${extra}`
const pr = (over: Partial<Parameters<typeof pullRequestShapeViolations>[0]> = {}) =>
  pullRequestShapeViolations({
    title: 'DEV-1 change',
    body: body(),
    head: 'DEV-1-x',
    base: 'main',
    ...over,
  })

test('a subject is keyed, at most 63 characters and has no period', () => {
  expect(commitShapeViolations(subject(63))).toEqual([])
  expect(codes(commitShapeViolations(subject(64)))).toEqual(['commit.subject-shape'])
  expect(codes(commitShapeViolations('fix the thing'))).toEqual(['commit.subject-shape'])
  expect(codes(commitShapeViolations('DEV-1 done.'))).toEqual(['commit.subject-shape'])
  expect(codes(pr({ title: subject(64) }))).toEqual(['pull-request.title-shape'])
  expect(pr({ title: subject(63) })).toEqual([])
})

test('a commit body follows a blank line and holds at most 1000 characters', () => {
  const message = (length: number) => `DEV-1 x\n\n${'y'.repeat(length)}`
  expect(commitShapeViolations(message(1000))).toEqual([])
  expect(codes(commitShapeViolations(message(1001)))).toEqual(['commit.body-shape'])
  expect(codes(commitShapeViolations('DEV-1 x\nbody'))).toEqual(['commit.body-shape'])
})

test('comment and scissors lines are not part of the message', () => {
  const raw = `DEV-1 x\n# note\n\nbody\n# ------------------------ >8 ------------------------\n${'d'.repeat(2000)}`
  expect(commitMessageText(raw)).toBe('DEV-1 x\n\nbody')
})

test('a pull request body holds at most 2000 characters', () => {
  const sized = (length: number) => body() + 'y'.repeat(length - body().length)
  expect(pr({ body: sized(2000) })).toEqual([])
  expect(codes(pr({ body: sized(2001) }))).toEqual(['pull-request.body-shape'])
})

test('What changed holds at most five points, nested ones counted', () => {
  const five = '- a\n- b\n  - c\n1. d\n* e'
  expect(pr({ body: body(five) })).toEqual([])
  expect(pr({ body: body(`${five}\n- f`) })[0]?.rule).toContain('has 6 points')
})

test('sections are required, filled, ordered and closed to others', () => {
  const rule = (text: string) => pr({ body: text })[0]?.rule ?? ''
  expect(pr({ body: `intro\n\n${body()}\n\n## After release\nwatch\n\nClass guard: x` })).toEqual(
    [],
  )
  expect(rule('## Why\na\n\n## Checks\nb')).toContain('is missing `## What changed`')
  expect(rule('## Why\na\n\n## Checks\nb\n\n## What changed\n- c')).toContain('section order')
  expect(rule(`## After release\nx\n\n${body()}`)).toContain('section order')
  expect(rule(`${body()}\n\n## Notes\nx`)).toContain('`## Notes`')
  expect(rule('## Why\n\n## What changed\n- c\n\n## Checks\nb')).toContain('nothing under `## Why`')
  expect(pr({ body: body('- one', '\n```\n## not a heading\n```') })).toEqual([])
})

test('file paths are refused under What changed and URLs are not paths', () => {
  for (const path of [
    'src/check/shape',
    '`check-shape.ts`',
    'docs/Gate.md',
    '(shared/a.py:12)',
    'package.json.',
  ]) {
    expect(pr({ body: body(`- touched ${path}`) })[0]?.rule).toContain('names file paths')
  }
  for (const text of [
    'https://github.com/a/b/pull/1',
    '[link](https://example.com/x/y.md)',
    'Node.js and README.md',
    'read/write access',
    'e.g. this',
  ]) {
    expect(pr({ body: body(`- ${text}`) })).toEqual([])
  }
  expect(pr({ body: body('- one', ' on shared/commit-shape.test.ts') })).toEqual([])
  expect(pr({ body: body('- one\n\nClass guard: src/a/b (before 1, after 0)') })).toEqual([])
})

test('generated subjects, bot authors and release pull requests pass', () => {
  for (const start of ['Merge ', 'Revert "', 'fixup! ', 'squash! ', 'amend! ', 'checkpoint run ']) {
    expect(commitShapeViolations(`${start}${'x'.repeat(90)}.`)).toEqual([])
    expect(pr({ title: `${start}x`, body: '' })).toEqual([])
  }
  expect(commitShapeViolations('Bump x.', 'dependabot[bot]')).toEqual([])
  expect(pr({ title: 'Bump', body: '', author: 'dependabot[bot]' })).toEqual([])
  expect(pr({ title: 'Release', body: '', head: 'develop' })).toEqual([])
  expect(isReleasePullRequest('main', 'master')).toBe(true)
  expect(isReleasePullRequest('main', 'main')).toBe(false)
  expect(isReleasePullRequest('develop', 'develop')).toBe(false)
})

test('each refusal names its fix and only the last carries the guide', () => {
  const found = commitShapeViolations(`no key\n\n${'y'.repeat(1001)}`)
  const text = renderShapeRefusals(
    found.map((violation) => ({ violation, subject: 'the commit' })),
    { remedy: (code) => ({ kind: 'edit', text: `pass ${code}` }) },
  )
  expect(text).toContain('refusal: commit.subject-shape')
  expect(text).toContain('refusal: commit.body-shape')
  expect(text).toContain('cleared by: pass commit.body-shape')
  expect(text.split('Writing a commit or pull request')).toHaveLength(2)
  expect(renderShapeRefusals([], { remedy: () => ({ kind: 'edit', text: '' }) })).toBe('')
})

test('a date is not a file path, and only a generated checkpoint is exempt', () => {
  const body = '## Why\na\n## What changed\n- Ships 2027/01/01\n## Checks\nb'
  const text = { title: 'DEV-1 Ship', body, head: 'DEV-1', base: 'main' }
  expect(pullRequestShapeViolations(text)).toEqual([])
  expect(commitShapeViolations('checkpoint run 01a2d1ea-72f #1')).toEqual([])
  expect(commitShapeViolations('checkpoint run of my own work.')).not.toEqual([])
})
