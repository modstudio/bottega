import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const roots = [join(import.meta.dir, '..'), join(import.meta.dir, '..', '..', '..', 'shared')]
const isTest = (name: string) => /\.(test|fixture)\.tsx?$|\.test-support\.tsx?$/.test(name)

function* productionFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') yield* productionFiles(path)
    } else if (/\.tsx?$/.test(entry.name) && !isTest(entry.name)) yield path
  }
}

test('no production file writes the retired note-only enforcement value', () => {
  const writers = roots
    .flatMap((root) => [...productionFiles(root)])
    .filter((path) => /['"`]note-only['"`]/.test(readFileSync(path, 'utf8')))
  expect(writers).toEqual([])
})
