// concern: workflow production mirror parity
/** Compares the production definitions the machine can serve in each member space. */
import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { sameWorkflowTreeValue } from './workflow-tree.ts'

const MAX_PRODUCTION_DEFINITIONS = 256
type Space = { spaceId: string; slug: string }
type DefinitionRow = { kind: 'catalogue' | 'workflow'; slug: string; definition: string }

function productionRows(database: Database, spaceId: string) {
  return database
    .query<DefinitionRow, [string, string, number]>(
      `SELECT 'catalogue' AS kind, c.slug, v.definition
       FROM step_catalogue c JOIN step_catalogue_version v ON v.catalogue_record_id = c.record_id
       WHERE c.space_id = ? AND c.slug = 'shared' AND v.status = 'production' AND v.superseded_at IS NULL
     UNION ALL
     SELECT 'workflow', w.slug, v.definition
       FROM workflow w JOIN workflow_version v ON v.workflow_record_id = w.record_id
       WHERE w.space_id = ? AND v.status = 'production' AND v.superseded_at IS NULL
     LIMIT ?`,
    )
    .all(spaceId, spaceId, MAX_PRODUCTION_DEFINITIONS + 1)
}

function definitions(rows: DefinitionRow[]) {
  return new Map(
    rows.map(({ kind, slug, definition }) => [`${kind} ${slug}`, JSON.parse(definition)]),
  )
}

export function workflowSpaceParity(database: Database, spaces: readonly Space[]) {
  const started = performance.now()
  const source = spaces.find(({ slug }) => slug === PLATFORM_SLUG)
  const refresh = `${PLATFORM_SLUG} record sync`
  const finished = (lines: string[], failed = false) => ({
    lines,
    failed,
    elapsedMs: performance.now() - started,
  })
  if (!source)
    return finished([
      `workflow parity: not checked because membership in space ${PLATFORM_SLUG} is unavailable; run ${refresh}`,
    ])
  const base = productionRows(database, source.spaceId)
  if (base.length === 0 || base.length > MAX_PRODUCTION_DEFINITIONS)
    return finished([
      `workflow parity: space ${source.slug} not checked because its production mirror is empty or exceeds the read limit; run ${refresh}`,
    ])
  const expected = definitions(base)
  let failed = false
  const lines = spaces
    .filter(({ spaceId }) => spaceId !== source.spaceId)
    .flatMap((space) => {
      const rows = productionRows(database, space.spaceId)
      if (rows.length === 0 || rows.length > MAX_PRODUCTION_DEFINITIONS)
        return [
          `workflow parity: space ${space.slug} not checked because its production mirror is empty or exceeds the read limit; run ${refresh}`,
        ]
      const actual = definitions(rows)
      return [...expected].flatMap(([name, definition]) => {
        if (sameWorkflowTreeValue(definition, actual.get(name))) return []
        failed = true
        const issue = actual.has(name) ? 'differs' : 'is missing'
        return [
          `workflow parity: space ${space.slug} ${name} ${issue}; run ${refresh}, then ${PLATFORM_SLUG} workflow promote-tree --space ${space.slug} --reason "restore shared workflow definitions"`,
        ]
      })
    })
  return finished(lines, failed)
}
