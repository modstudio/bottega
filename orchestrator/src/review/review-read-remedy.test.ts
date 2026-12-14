import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

test('Review read remedies built outside the one builder', () => {
  const began = performance.now()
  const repositoryRoot = resolve(import.meta.dir, '../../..')
  const builder = 'orchestrator/src/review/review-read-remedy.ts'
  const violations: string[] = []
  let scannedFiles = 0

  for (const relativePath of new Bun.Glob('orchestrator/**/*.ts').scanSync(repositoryRoot)) {
    if (relativePath === builder || relativePath.endsWith('.test.ts')) continue
    scannedFiles += 1
    const source = readFileSync(resolve(repositoryRoot, relativePath), 'utf8')
    const buildsReviewReadCommand = source.split('\n').some((line) => {
      if (
        relativePath === 'orchestrator/src/review/review-read.ts' &&
        line.includes('review read [--cwd <tree>] [--sha <tip>] --note <text>')
      ) {
        return false
      }
      return (
        line.includes('review read --') ||
        line.includes('REVIEW_READ_VERB') ||
        /review read\s+(?:\[[^\]]+\]\s*)*--(?:sha|note|cwd)\b/.test(line)
      )
    })
    if (buildsReviewReadCommand) violations.push(relativePath)
  }

  const elapsedMs = performance.now() - began
  console.log(
    `Class guard: Review read remedies built outside the one builder (before 5, after ${violations.length}); ${elapsedMs.toFixed(3)}ms`,
  )
  expect(scannedFiles).toBeGreaterThan(0)
  expect(violations).toEqual([])
})
