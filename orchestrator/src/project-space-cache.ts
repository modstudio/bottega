// concern: project-space-cache
/** Owns the cached hosted-space route for each local project. */
import type { Database } from 'bun:sqlite'

const PROJECT_SPACES = 'record_project_spaces'
const PERSONAL_SPACE = 'record_personal_space'

function read(local: Database): string | undefined {
  return local
    .query<{ value: string }, [string]>('SELECT value FROM schema_meta WHERE key=?')
    .get(PROJECT_SPACES)?.value
}

function write(local: Database, value: string): void {
  local
    .query(
      'INSERT INTO schema_meta (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    )
    .run(PROJECT_SPACES, value)
}

export function rememberProjectSpace(
  local: Database,
  project: string,
  spaceId: string | null,
): void {
  const spaces = cachedProjectSpaces(local)
  spaces[project] = spaceId
  write(local, JSON.stringify(spaces))
}

export function cachedProjectSpaces(local: Database): Record<string, string | null> {
  const stored = read(local)
  if (!stored) return {}
  try {
    return JSON.parse(stored) as Record<string, string | null>
  } catch {
    return {}
  }
}

export function cachedProjectSpace(local: Database, project: string | null): string | null {
  if (!project) return null
  return cachedProjectSpaces(local)[project] ?? null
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
