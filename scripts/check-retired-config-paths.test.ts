import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { retiredConfigPathFindings } from './check-retired-config-paths.ts'

test('rejects retired config paths and accepts their current replacements', () => {
  const root = mkdtempSync(join(tmpdir(), 'retired-config-paths-'))
  const directory = join(root, 'scripts/deploy')
  mkdirSync(directory, { recursive: true })
  try {
    writeFileSync(join(directory, 'retired'), 'echo "postgres/owner/url"\n')
    writeFileSync(join(directory, 'current'), 'echo "postgres/owner/connection-url"\n')

    expect(retiredConfigPathFindings(root, ['scripts/deploy/retired'])).toEqual([
      "scripts/deploy/retired:1: string literal contains retired config path 'postgres/owner/url'",
    ])
    expect(retiredConfigPathFindings(root, ['scripts/deploy/current'])).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
