// concern: project-space
/** Owns local routing from a project to its complete cached hosted catalogues. */
import type { Database } from 'bun:sqlite'
import { cachedProjectSpace } from './project-space-cache.ts'

const ACTIVE_SPACE = 'record_active_space'
const PERSONAL_SPACE = 'record_personal_space'

export function effectiveProjectSpace(local: Database, project: string | null): string | null {
  return cachedProjectSpace(local, project)
}

export function rememberActiveRecordSpace(local: Database, spaceId: string): void {
  local
    .query(
      'INSERT INTO schema_meta (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    )
    .run(ACTIVE_SPACE, spaceId)
}

export function activeRecordSpace(local: Database): string | null {
  const value = local
    .query<{ value: string }, [string]>('SELECT value FROM schema_meta WHERE key=?')
    .get(ACTIVE_SPACE)?.value
  return value ?? null
}

/** Remembers the personal space so readers with no identity can tell which space owns a project-less doc. */
export function rememberPersonalRecordSpace(local: Database, spaceId: string): void {
  local
    .query(
      'INSERT INTO schema_meta (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    )
    .run(PERSONAL_SPACE, spaceId)
}

export function personalRecordSpace(local: Database): string | null {
  const value = local
    .query<{ value: string }, [string]>('SELECT value FROM schema_meta WHERE key=?')
    .get(PERSONAL_SPACE)?.value
  return value ?? null
}

/**
 * Chooses the only space from which workflow and step-catalogue reads may resolve.
 * Local lifecycle writes remain NULL-space: record write authority reaches them only on an
 * unbound machine, where this decision also resolves project-less reads to NULL.
 */
export function workflowReadSpace(input: {
  project: string | null
  projectSpace: string | null | undefined
  activeSpace: string | null
  localAuthoritative: boolean
  missingActiveSpaceRefusal: string
  missingProjectRouteRefusal: string
  rejectedProjectRouteRefusal: string
}): { spaceId: string | null } | { refused: string } {
  const routed = input.project ? input.projectSpace : input.activeSpace
  if (routed) return { spaceId: routed }
  if (input.localAuthoritative) return { spaceId: null }
  if (!input.project) return { refused: input.missingActiveSpaceRefusal }
  return {
    refused:
      input.projectSpace === undefined
        ? input.missingProjectRouteRefusal
        : input.rejectedProjectRouteRefusal,
  }
}
