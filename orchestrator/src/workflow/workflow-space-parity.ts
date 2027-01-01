// concern: workflow production mirror parity
/** Compares the production definitions the machine serves in each member space. */
import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { cachedProjectSpaces } from '../project-space-cache.ts'
import { selectedStepCatalogue } from './step-catalogue.ts'
import { sameWorkflowTreeValue } from './workflow-tree.ts'
import { productionWorkflows } from './workflows.ts'

type Space = { spaceId: string; slug: string }

/** The definitions one space serves, or why the local mirror cannot say. */
function servedDefinitions(database: Database, spaceId: string) {
  let catalogue: ReturnType<typeof selectedStepCatalogue>
  try {
    catalogue = selectedStepCatalogue(undefined, database, spaceId)
  } catch (cause) {
    return { reason: (cause as Error).message }
  }
  return {
    definitions: new Map<string, unknown>([
      ['catalogue', catalogue.definition],
      ...productionWorkflows(database, spaceId).map(
        ({ slug, definition }) => [slug, definition] as const,
      ),
    ]),
  }
}

function repairCommand(name: string) {
  const verb = name === 'catalogue' ? 'workflow catalogue' : 'workflow'
  const target = name === 'catalogue' ? '' : ` ${name}`
  return `${PLATFORM_SLUG} ${verb} promote${target} <version> --space ${PLATFORM_SLUG} --reason "restore shared workflow definitions", with the version that ${PLATFORM_SLUG} ${verb} versions${target} --space ${PLATFORM_SLUG} marks as production`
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
  const notChecked = (slug: string, reason: string) =>
    `workflow parity: space ${slug} not checked because ${reason}; run ${refresh}`
  const expected = servedDefinitions(database, source.spaceId)
  if (!expected.definitions) return finished([notChecked(source.slug, expected.reason)])
  const projectSpaces = new Set(Object.values(cachedProjectSpaces(database)))
  let failed = false
  const lines = spaces
    .filter(({ spaceId }) => spaceId !== source.spaceId)
    .flatMap((space) => {
      if (!projectSpaces.has(space.spaceId))
        return [
          `workflow parity: space ${space.slug} not compared because no registered project uses it`,
        ]
      const actual = servedDefinitions(database, space.spaceId)
      if (!actual.definitions) return [notChecked(space.slug, actual.reason)]
      return [...expected.definitions].flatMap(([name, definition]) => {
        if (sameWorkflowTreeValue(definition, actual.definitions.get(name))) return []
        failed = true
        const issue = actual.definitions.has(name) ? 'differs' : 'is missing'
        return [
          `workflow parity: space ${space.slug} ${name} ${issue}; run ${refresh}, and if it still ${issue}, ${repairCommand(name)}`,
        ]
      })
    })
  return finished(lines, failed)
}
