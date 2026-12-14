// concern: pull-request local store migration notice
/** Names the post-merge machine update needed by local store migrations. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'

export const LOCAL_STORE_MIGRATION_FOLDERS = [
  'orchestrator/migrations/',
  'hub/migrations/',
] as const

export function pullRequestStoreMigrationNotice(changedPaths: readonly string[]): string | null {
  const notices = LOCAL_STORE_MIGRATION_FOLDERS.flatMap((folder) => {
    const migrations = changedPaths.filter((path) => path.startsWith(folder))
    if (migrations.length === 0) return []
    const noun = migrations.length === 1 ? 'file' : 'files'
    return [
      `this change changes ${migrations.length} local store migration ${noun} in ${folder} (first: ${migrations[0]}); after it merges, run ${PLATFORM_SLUG} machine update on each machine to apply them`,
    ]
  })
  return notices.length === 0 ? null : notices.join('\n')
}
