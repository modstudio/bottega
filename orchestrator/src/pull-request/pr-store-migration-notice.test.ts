import { describe, expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { readTrackedReleaseRungs } from '../release/release-rungs.ts'
import { declaredGlobsMatch } from '../review/review-declared-globs.ts'
import {
  LOCAL_STORE_MIGRATION_FOLDERS,
  pullRequestStoreMigrationNotice,
} from './pr-store-migration-notice.ts'

const cases: { name: string; paths: string[]; expected: string | null }[] = [
  {
    name: 'orchestrator migration',
    paths: ['orchestrator/migrations/0251_example.sql'],
    expected: `this change changes 1 local store migration file in orchestrator/migrations/ (first: orchestrator/migrations/0251_example.sql); after it merges, run ${PLATFORM_SLUG} machine update on each machine to apply them`,
  },
  {
    name: 'hub migration',
    paths: ['hub/migrations/0064_example.sql'],
    expected: `this change changes 1 local store migration file in hub/migrations/ (first: hub/migrations/0064_example.sql); after it merges, run ${PLATFORM_SLUG} machine update on each machine to apply them`,
  },
  {
    name: 'both local stores',
    paths: ['orchestrator/migrations/0251_example.sql', 'hub/migrations/0064_example.sql'],
    expected: `this change changes 1 local store migration file in orchestrator/migrations/ (first: orchestrator/migrations/0251_example.sql); after it merges, run ${PLATFORM_SLUG} machine update on each machine to apply them\nthis change changes 1 local store migration file in hub/migrations/ (first: hub/migrations/0064_example.sql); after it merges, run ${PLATFORM_SLUG} machine update on each machine to apply them`,
  },
  { name: 'no migration', paths: ['orchestrator/src/index.ts'], expected: null },
  {
    name: 'record migration only',
    paths: ['shared/record/migrations/0042_example.sql'],
    expected: null,
  },
  {
    name: 'many orchestrator migrations',
    paths: [
      'orchestrator/migrations/0252_second.sql',
      'orchestrator/src/index.ts',
      'orchestrator/migrations/0251_first.sql',
    ],
    expected: `this change changes 2 local store migration files in orchestrator/migrations/ (first: orchestrator/migrations/0252_second.sql); after it merges, run ${PLATFORM_SLUG} machine update on each machine to apply them`,
  },
]

describe('pullRequestStoreMigrationNotice', () => {
  test.each(cases)('$name', ({ paths, expected }) => {
    expect(pullRequestStoreMigrationNotice(paths)).toBe(expected)
  })
})

function migrationFolders(root: string): string[] {
  const found: string[] = []
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || ['.claude', '.git', 'node_modules'].includes(entry.name)) continue
      const child = join(directory, entry.name)
      if (entry.name === 'migrations') {
        found.push(`${relative(root, child).replaceAll('\\', '/')}/`)
        continue
      }
      visit(child)
    }
  }
  visit(root)
  return found.sort()
}

test('every migration folder is covered by a release rung or the local store notice', () => {
  const root = join(import.meta.dir, '../../..')
  const releaseRungs = readTrackedReleaseRungs(root)
  const requiredGlobs = releaseRungs.rungs.flatMap((rung) => rung.requiredWhenChanged ?? [])
  const uncovered = migrationFolders(root).filter(
    (folder) =>
      !LOCAL_STORE_MIGRATION_FOLDERS.includes(
        folder as (typeof LOCAL_STORE_MIGRATION_FOLDERS)[number],
      ) && !declaredGlobsMatch([`${folder}migration.sql`], requiredGlobs),
  )
  expect(uncovered).toEqual([])
})
