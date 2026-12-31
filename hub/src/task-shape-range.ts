// concern: task shape range
/** Decides which tasks a shape run counts by date, and which complete reads it records. Pure; reads no store, tracker or clock. */

const DEFAULT_DAYS = 30
const DAY_MS = 86_400_000

/** When each project's last complete read started: `open` covers unfinished tasks, `closed` all. */
export type CompleteReads = Record<string, { open?: string; closed?: string }>

type Mark = keyof CompleteReads[string]

/** The flags as instants. `since` is absent for the default and null for `all`. */
type RequestedRange = { since?: number | null; until: string | null }

export type ShapeRangePlan = {
  mark: Mark
  now: Date
  /** The lower bound of each project in the run; null is no bound. */
  bounds: Map<string, number | null>
  /** The earliest lower bound applied, and the last day counted. */
  range: { since: string | null; until: string | null }
  /** The projects whose lower bound is not the default one, with theirs. */
  projects: Record<string, string>
}

function dayStart(flag: string, text: string): number {
  const at = /^\d{4}-\d{2}-\d{2}$/.test(text) ? Date.parse(`${text}T00:00:00.000Z`) : Number.NaN
  if (!Number.isNaN(at) && new Date(at).toISOString().startsWith(text)) return at
  const allowed = flag === '--since' ? "a date as YYYY-MM-DD or 'all'" : 'a date as YYYY-MM-DD'
  throw new Error(`${flag} must be ${allowed}, not '${text}'`)
}

export function requestedShapeRange(flags: { since?: string; until?: string }): RequestedRange {
  const since =
    flags.since === undefined
      ? undefined
      : flags.since === 'all'
        ? null
        : dayStart('--since', flags.since)
  const until = flags.until === undefined ? null : dayStart('--until', flags.until)
  if (typeof since === 'number' && until !== null && since > until)
    throw new Error(`--since ${flags.since} is after --until ${flags.until}`)
  return { since, until: flags.until ?? null }
}

const defaultStart = (now: Date): number => now.getTime() - DEFAULT_DAYS * DAY_MS

/** The start a run without --since has: 30 days ago, or an older last complete read. */
function catchUpStart(reads: CompleteReads, project: string, mark: Mark, now: Date): number {
  const last = reads[project]?.[mark]
  return last === undefined ? defaultStart(now) : Math.min(defaultStart(now), Date.parse(last))
}

const untilEnd = (until: string | null): number =>
  until === null ? Number.POSITIVE_INFINITY : dayStart('--until', until) + DAY_MS

const instant = (at: number | null): string | null =>
  at === null ? null : new Date(at).toISOString()

export function planShapeRange(input: {
  requested: RequestedRange
  projects: Iterable<string>
  reads: CompleteReads
  readsClosed: boolean
  now: Date
}): ShapeRangePlan {
  const { requested, reads, now } = input
  const mark: Mark = input.readsClosed ? 'closed' : 'open'
  const bounds = new Map(
    [...new Set(input.projects)].map((project) => [
      project,
      requested.since === undefined ? catchUpStart(reads, project, mark, now) : requested.since,
    ]),
  )
  const usual = requested.since === undefined ? defaultStart(now) : requested.since
  const applied = bounds.size ? [...bounds.values()] : [usual]
  const earliest = applied.includes(null) ? null : Math.min(...(applied as number[]))
  if (earliest !== null && earliest >= untilEnd(requested.until))
    throw new Error(
      `--until ${requested.until} is before the default start ${instant(earliest)}; pass --since`,
    )
  return {
    mark,
    now,
    bounds,
    range: { since: instant(earliest), until: requested.until },
    projects: Object.fromEntries(
      [...bounds].flatMap(([project, at]) => (at === usual ? [] : [[project, instant(at)!]])),
    ),
  }
}

type DatedTask = { project: string; updated_at: string | null; closed_at: string | null }

/** A task is dated by the later of its update and its close; one with neither is kept. */
export function inShapeRange(plan: ShapeRangePlan, task: DatedTask): boolean {
  const stamps = [task.updated_at, task.closed_at]
    .map((stamp) => (stamp ? Date.parse(stamp) : Number.NaN))
    .filter(Number.isFinite)
  if (!stamps.length) return true
  const at = Math.max(...stamps)
  const since = plan.bounds.get(task.project) ?? null
  return (since === null || at >= since) && at < untilEnd(plan.range.until)
}

export function describeShapeRange(plan: ShapeRangePlan): string {
  const { since, until } = plan.range
  const from = since === null ? 'with no lower bound' : `since ${since}`
  const line = `range: tasks changed or closed ${from}${until === null ? '' : ` through ${until}`}`
  const differing = Object.entries(plan.projects).map(([name, at]) => `${name} since ${at}`)
  if (!differing.length) return line
  const rest =
    differing.length < plan.bounds.size
      ? `; every other project since ${instant(defaultStart(plan.now))}`
      : ''
  return `${line}; by project: ${differing.join(', ')}${rest}`
}

/**
 * The reads after a run that left nothing unread, or null when it records none. A mark advances only
 * when the run reached back to the start that mark would have had by default, so no gap is skipped.
 */
export function advanceCompleteReads(
  reads: CompleteReads,
  plan: ShapeRangePlan,
  startedAt: string,
  unreadProjects: ReadonlySet<string>,
): CompleteReads | null {
  const complete = [...plan.bounds].filter(([project]) => !unreadProjects.has(project))
  if (plan.range.until !== null || !complete.length) return null
  const marks: Mark[] = plan.mark === 'closed' ? ['open', 'closed'] : ['open']
  const next = { ...reads }
  for (const [project, since] of complete)
    for (const mark of marks)
      if (since === null || since <= catchUpStart(reads, project, mark, plan.now))
        next[project] = { ...next[project], [mark]: startedAt }
  return next
}
