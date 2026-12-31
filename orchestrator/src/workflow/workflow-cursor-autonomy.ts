// concern: workflow cursor stored autonomy
/** Reads a cursor's pinned autonomy snapshot without inventing absent ship-to facts. */

import { SHIP_TO_VALUES, storedShipToLevel } from '../../../shared/ship-to.ts'
import {
  type AutonomyResolution,
  autonomyValues,
  type CursorAutonomyDifference,
  type CursorAutonomyResolution,
  type LiveCursorAutonomy,
  type RulingsResolution,
  type StoredAutonomyResolution,
} from './autonomy.ts'
import { isFlowCursor } from './flow-cursor-row.ts'
import { workflowCursorComposeCommand } from './workflow-cursor-format.ts'
export type CursorAutonomyRow = {
  id: number
  record_id: string
  workflow_slug: string
  project: string
  mode_slug: string
  args: string
  autonomy: string | null
}

type ResolutionEntry = { value: string; scope: string }

function storedCursorAutonomy(
  autonomy: AutonomyResolution | undefined,
): AutonomyResolution | undefined {
  if (!autonomy) return undefined
  return {
    ...autonomy,
    ...(autonomy.session
      ? {
          session: Object.fromEntries(
            Object.entries(autonomy.session).filter(([key]) => key !== 'shipTo'),
          ),
        }
      : {}),
  }
}

function storedCursorAutonomyJson(
  autonomy: AutonomyResolution | undefined,
  fallback: { steps: Record<string, unknown>; rulings: unknown },
): string {
  return JSON.stringify(storedCursorAutonomy(autonomy) ?? fallback)
}

export function storedCursorAutonomyForComposition(
  autonomy: AutonomyResolution | undefined,
  composition: {
    steps: Array<{ slug: string; resolvedAutonomy: unknown }>
    rulings: unknown
  },
): string {
  return storedCursorAutonomyJson(autonomy, {
    steps: Object.fromEntries(composition.steps.map((step) => [step.slug, step.resolvedAutonomy])),
    rulings: composition.rulings,
  })
}

function stricterEntry<T extends ResolutionEntry>(
  subject: string,
  pinned: T,
  live: T | undefined,
  values: readonly string[],
  differences: CursorAutonomyDifference[],
): T {
  if (!live || live.value === pinned.value) return pinned
  const pinnedRank = values.indexOf(pinned.value)
  const liveRank = values.indexOf(live.value)
  if (pinnedRank < 0 || liveRank < 0) return pinned
  if (liveRank < pinnedRank) return live
  differences.push({ subject, pinned: pinned.value, live: live.value })
  return pinned
}

export function combineCursorRulings(
  pinned: RulingsResolution,
  live: RulingsResolution | undefined,
): RulingsResolution {
  return stricterEntry('rulings', pinned, live, ['user', 'agent'], [])
}

export function combineCursorAutonomy(
  pinned: CursorAutonomyResolution,
  live?: AutonomyResolution,
): {
  resolution: CursorAutonomyResolution
  looserLiveDifferences: CursorAutonomyDifference[]
} {
  if (!live) return { resolution: pinned, looserLiveDifferences: [] }
  const differences: CursorAutonomyDifference[] = []
  const steps = {
    ...live.steps,
    ...Object.fromEntries(
      Object.entries(pinned.steps).map(([slug, entry]) => [
        slug,
        stricterEntry(`steps.${slug}`, entry, live.steps[slug], autonomyValues, differences),
      ]),
    ),
  }
  const stages = pinned.stages
    ? Object.fromEntries(
        Object.entries(pinned.stages).map(([stage, entry]) => [
          stage,
          stricterEntry(
            `stages.${stage}`,
            entry,
            live.stages?.[stage as keyof typeof live.stages],
            autonomyValues,
            differences,
          ),
        ]),
      )
    : undefined
  const rulings = stricterEntry(
    'rulings',
    pinned.rulings,
    live.rulings,
    ['user', 'agent'],
    differences,
  )
  const shipTo = pinned.shipTo
    ? stricterEntry('ship-to', pinned.shipTo, live.shipTo, SHIP_TO_VALUES, differences)
    : undefined
  const notes = [...new Set([pinned.note, live.note])].filter((note): note is string =>
    Boolean(note),
  )
  return {
    resolution: {
      ...pinned,
      steps,
      stages,
      rulings,
      shipTo,
      ...(notes.length ? { note: notes.join('; ') } : {}),
    },
    looserLiveDifferences: differences,
  }
}

export function mapStoredAutonomyResolution(
  stored: StoredAutonomyResolution,
): StoredAutonomyResolution {
  const legacyLevel = stored.release ? storedShipToLevel(stored.release.value) : undefined
  return {
    ...stored,
    ...(!stored.shipTo && stored.release && legacyLevel
      ? { shipTo: { ...stored.release, value: legacyLevel } }
      : {}),
  }
}

export function cursorAutonomy(
  row: CursorAutonomyRow,
  live?: LiveCursorAutonomy,
): CursorAutonomyResolution | undefined {
  const cursor = { id: row.id, composeCommand: workflowCursorComposeCommand(row) }
  // A flow stores no settings of its own, so the project's live settings rule each step.
  if (!row.autonomy)
    return isFlowCursor(row) && live?.resolution ? { ...live.resolution, cursor } : undefined
  const stored = mapStoredAutonomyResolution(JSON.parse(row.autonomy) as StoredAutonomyResolution)
  const pinned = {
    ...stored,
    cursor,
  } satisfies CursorAutonomyResolution
  const combined = combineCursorAutonomy(pinned, live?.resolution)
  return {
    ...combined.resolution,
    ...(combined.looserLiveDifferences.length
      ? { looserLiveDifferences: combined.looserLiveDifferences }
      : {}),
    ...(live?.unavailableReason ? { liveUnavailableReason: live.unavailableReason } : {}),
  }
}
