import { z } from 'zod'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'

export const FRICTION_PATH = '/v1/reports/friction'
export const frictionCalendar = { timeZone: 'America/New_York', defaultWeeks: 4, maxWeeks: 12 }
export const frictionRequest = z.object({
  weeks: z.coerce
    .number()
    .int()
    .min(1)
    .max(frictionCalendar.maxWeeks)
    .default(frictionCalendar.defaultWeeks),
  project: z.string().trim().min(1).optional(),
  at: z.iso.datetime(),
})
export type FrictionRequest = z.infer<typeof frictionRequest>

const calendar = new Intl.DateTimeFormat('en-CA', {
  timeZone: frictionCalendar.timeZone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

export function frictionWeeks({ at, weeks }: FrictionRequest) {
  const monday = new Date(`${calendar.format(new Date(at))}T00:00:00Z`)
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7))
  return Array.from({ length: weeks + 1 }, (_, index) => {
    const day = new Date(monday)
    day.setUTCDate(day.getUTCDate() - 7 * (weeks - index))
    return { start: day.toISOString().slice(0, 10), partial: index === weeks }
  })
}

const frictionMeasures = {
  setup: ['Failed setups', 'implement runs'],
  override: ['Wrong refusals passed', 'runs'],
  notes: [`New notes against ${PLATFORM_SLUG}`, 'shipped tasks'],
  outside: ['Runs outside a workflow', 'first-turn runs'],
  unlinked: ['Unlinked switches', 'stages opened'],
  stuck: ['Stuck cursors', 'open cursors'],
} as const

export type FrictionMeasure = keyof typeof frictionMeasures
const measureKeys = Object.keys(frictionMeasures) as [FrictionMeasure, ...FrictionMeasure[]]
const count = z.number().int().nonnegative()
const countSchema = z.object({
  measure: z.enum(measureKeys),
  week: z.iso.date(),
  scope: z.enum(['total', 'project', 'machine']),
  label: z.string().nullable(),
  raw: count,
  incidents: count,
  work: count,
  unattributed: count,
})
const machineSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  latest_run: z.iso.datetime().nullable(),
})
export const frictionSpace = z.object({
  counts: z.array(countSchema),
  machines: z.array(machineSchema),
})
export type FrictionCount = z.infer<typeof countSchema>
export type FrictionMachine = z.infer<typeof machineSchema>
export type FrictionSpace = z.infer<typeof frictionSpace>
export type NamedSpace = { spaceId: string; slug: string }
type SpaceResult = NamedSpace & ({ data: FrictionSpace } | { error: string })
type ScopedCount = FrictionCount & { space: NamedSpace | null }
type Split = Pick<ScopedCount, 'scope' | 'label' | 'space'>
type FrictionCell =
  | { reason: 'n/a' | 'unavailable' }
  | (Pick<FrictionCount, 'raw' | 'incidents' | 'work' | 'unattributed'> & { rate: number | null })

function splitKey({ scope, label, space }: Split) {
  return JSON.stringify([scope, label, space?.spaceId ?? null])
}

function combineCounts(rows: ScopedCount[]) {
  const counts = new Map<string, ScopedCount>()
  for (const row of rows) {
    const key = JSON.stringify([row.measure, row.week, splitKey(row)])
    const prior = counts.get(key)
    counts.set(
      key,
      prior
        ? {
            ...row,
            raw: prior.raw + row.raw,
            incidents: prior.incidents + row.incidents,
            work: prior.work + row.work,
            unattributed: prior.unattributed + row.unattributed,
          }
        : row,
    )
  }
  return [...counts.values()]
}

function combineMachines(rows: FrictionMachine[]) {
  const machines = new Map<string, FrictionMachine>()
  for (const row of rows) {
    const prior = machines.get(row.id)
    if (!prior || (row.latest_run ?? '') > (prior.latest_run ?? '')) machines.set(row.id, row)
  }
  return [...machines.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  )
}

function measureRows(
  measure: FrictionMeasure,
  weeks: ReturnType<typeof frictionWeeks>,
  counts: ScopedCount[],
  available: boolean,
  partialRead: boolean,
) {
  const rows = counts.filter((row) => row.measure === measure)
  const byCell = new Map(rows.map((row) => [JSON.stringify([splitKey(row), row.week]), row]))
  const labels = new Map<string, Split>()
  for (const { scope, label, space } of rows) {
    const split = { scope, label, space }
    if (scope !== 'total') labels.set(splitKey(split), split)
  }
  const ordered = [...labels.values()].sort(
    (a, b) =>
      a.scope.localeCompare(b.scope) ||
      (a.space?.slug ?? '').localeCompare(b.space?.slug ?? '') ||
      (a.label ?? '').localeCompare(b.label ?? ''),
  )
  const total: Split = { scope: 'total', label: null, space: null }
  return [total, ...ordered].map((split) => ({
    ...split,
    partial: partialRead && split.scope !== 'project',
    cells: weeks.map<FrictionCell>(({ start, partial }) => {
      if (measure === 'stuck' && !partial) return { reason: 'n/a' }
      if (!available) return { reason: 'unavailable' }
      const row = byCell.get(JSON.stringify([splitKey(split), start]))
      const { raw = 0, incidents = 0, work = 0, unattributed = 0 } = row ?? {}
      return { raw, incidents, work, unattributed, rate: work ? incidents / work : null }
    }),
  }))
}

export function assembleFriction(input: FrictionRequest, results: SpaceResult[]) {
  const weeks = frictionWeeks(input)
  const available = results.flatMap((result) => ('data' in result ? [result] : []))
  const counts = combineCounts(
    available.flatMap(({ spaceId, slug, data }) =>
      data.counts.map((row) => ({
        ...row,
        space: row.scope === 'project' ? { spaceId, slug } : null,
      })),
    ),
  )
  const failures = results.flatMap((result) => ('error' in result ? [result] : []))
  const partial = failures.length > 0
  return {
    weeks,
    asOf: input.at,
    project: input.project ?? null,
    partial,
    failures,
    spacesRead: available.length,
    machinesPartial: partial,
    machines: combineMachines(available.flatMap(({ data }) => data.machines)),
    measures: measureKeys.map((measure) => {
      const notesOutsideProject =
        measure === 'notes' && !!input.project && input.project !== PLATFORM_SLUG
      let note: string | undefined
      if (measure === 'notes')
        note = notesOutsideProject
          ? 'Notes are outside the selected project.'
          : `Notes are about ${PLATFORM_SLUG} itself and are not split by project or machine (no machine recorded), and sightings are not dated.`
      return {
        measure,
        label: frictionMeasures[measure][0],
        denominator: frictionMeasures[measure][1],
        note,
        rows: measureRows(
          measure,
          weeks,
          counts,
          available.length > 0 && !notesOutsideProject,
          partial,
        ),
      }
    }),
  }
}

export async function collectFriction(
  input: FrictionRequest,
  spaces: NamedSpace[],
  read: (space: NamedSpace, input: FrictionRequest) => Promise<FrictionSpace>,
) {
  const results = await Promise.all(
    spaces.map(async (space): Promise<SpaceResult> => {
      try {
        return { ...space, data: await read(space, input) }
      } catch (error) {
        return { ...space, error: error instanceof Error ? error.message : String(error) }
      }
    }),
  )
  return assembleFriction(input, results)
}

export type FrictionReport = ReturnType<typeof assembleFriction>
