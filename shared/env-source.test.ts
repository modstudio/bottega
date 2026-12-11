import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

function productionSources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return productionSources(path)
    return /\.[cm]?[jt]sx?$/.test(entry.name) && !entry.name.includes('.test.') ? [path] : []
  })
}

test('production has no import or definition of the retired hosted env resolver', () => {
  const sources = ['orchestrator/src', 'hub/src', 'shared', 'cli'].flatMap((directory) =>
    productionSources(join(ROOT, directory)),
  )
  const violations = sources
    .filter((path) => readFileSync(path, 'utf8').includes('readEnvValuesWithHosted'))
    .map((path) => path.slice(ROOT.length + 1))
  expect(violations).toEqual([])
})
