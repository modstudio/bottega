// concern: pull-request local store migration notice
/** Names the post-merge machine update needed by local store migrations. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'

export const LOCAL_STORE_MIGRATION_FOLDERS = [
  'orchestrator/migrations/',
  'hub/migrations/',
] as const

export function pullRequestStoreMigrationNotice(changedPaths: readonly string[]): string | null {
  return null
}
