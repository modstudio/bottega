// concern: collector leg health
/** Persists collector-leg outcomes and projects their freshness for public read surfaces. */

import type { CollectorLeg } from '../../shared/collector-command-schema.ts'
import { isTrackerLegSource, trackerLegSource } from '../../shared/collector-leg-source.ts'
import { collectionStaleness, trackerCollectionStaleness } from './collect-slow-health.ts'
import { db, writeTransaction } from './db.ts'
import type { HostedChangeQuarantineSummary } from './hosted-change-quarantine.ts'

const SETTING_PREFIX = 'collect.leg.'
const TRACKER_CONFLICT_FAILURE_PASSES = 3
const TRACKER_CONFLICT_STREAK_LIMIT = 256

export type DeferredTrackerTask = { key: string; reason: string }

export type CollectorLegState = {
  source: string
  lastSuccessAt: string | null
  lastError: string | null
  lastErrorAt: string | null
  failingSince: string | null
  consecutiveFailures?: number
  deferredTaskStreaks?: Record<string, number>
}

type UnreadableCollectorLegState = {
  unreadable: true
  key: string
}

export type CollectorLegObservation = CollectorLegState | UnreadableCollectorLegState

function settingKey(source: string): string {
  return `${SETTING_PREFIX}${encodeURIComponent(source)}`
}

function sourceFromSettingKey(key: string): string {
  const encoded = key.slice(SETTING_PREFIX.length)
  try {
    return decodeURIComponent(encoded)
  } catch {
    return encoded
  }
}

function parseState(value: string): CollectorLegState {
  const parsed: unknown = JSON.parse(value)
  if (!parsed || typeof parsed !== 'object')
    throw new Error('collector leg state was not an object')
  const row = parsed as Partial<CollectorLegState>
  const nullableString = (item: unknown) => item === null || typeof item === 'string'
  if (
    typeof row.source !== 'string' ||
    !nullableString(row.lastSuccessAt) ||
    !nullableString(row.lastError) ||
    !nullableString(row.lastErrorAt) ||
    !nullableString(row.failingSince) ||
    !(
      row.consecutiveFailures === undefined ||
      (Number.isInteger(row.consecutiveFailures) && row.consecutiveFailures >= 0)
    )
  )
    throw new Error(`collector leg state for ${row.source ?? 'unknown'} had invalid fields`)
  return row as CollectorLegState
}

function storedState(source: string): CollectorLegState | null {
  const row = db()
    .query<{ value: string }, [string]>('SELECT value FROM setting WHERE key = ?')
    .get(settingKey(source))
  if (!row) return null
  try {
    return parseState(row.value)
  } catch {
    return null
  }
}

function storeState(state: CollectorLegState): void {
  writeTransaction((conn) =>
    conn
      .query(
        `INSERT INTO setting(key,value) VALUES (?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      )
      .run(settingKey(state.source), JSON.stringify(state)),
  )
}

export function nextCollectorLegState(
  previous: CollectorLegState | null,
  source: string,
  at: string,
  error?: string,
): CollectorLegState {
  if (error !== undefined)
    return {
      source,
      lastSuccessAt: previous?.lastSuccessAt ?? null,
      lastError: error,
      lastErrorAt: at,
      failingSince: previous?.failingSince ?? at,
      consecutiveFailures: (previous?.consecutiveFailures ?? 0) + 1,
    }
  return {
    source,
    lastSuccessAt: at,
    lastError: previous?.lastError ?? null,
    lastErrorAt: previous?.lastErrorAt ?? null,
    failingSince: null,
    consecutiveFailures: 0,
  }
}

export function recordCollectorLegFailure(
  source: string,
  error: string,
  at: string,
): { logFailure: boolean } {
  const previous = storedState(source)
  storeState(nextCollectorLegState(previous, source, at, error))
  return { logFailure: previous?.failingSince == null || previous.lastError !== error }
}

export function recordCollectorLegSuccess(source: string, at: string): { logRecovery: boolean } {
  const previous = storedState(source)
  storeState(nextCollectorLegState(previous, source, at))
  return { logRecovery: previous?.failingSince != null }
}

export function trackerCollectorStreakDecision(
  previous: CollectorLegState | null,
  input: { source: string; error?: string; deferred?: readonly DeferredTrackerTask[] },
  at: string,
) {
  const deferred = [...new Map(input.deferred?.map((task) => [task.key, task])).values()]
  const streaks = deferred
    .map(({ key, reason }) => {
      const count = previous?.deferredTaskStreaks?.[key]
      return { key, reason, count: Number.isInteger(count) ? count! + 1 : 1 }
    })
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
  const recurring = streaks.filter(({ count }) => count >= TRACKER_CONFLICT_FAILURE_PASSES)
  const error =
    [input.error, ...recurring.map(({ reason }) => reason)].filter(Boolean).join('; ') || undefined
  const state: CollectorLegState = {
    ...nextCollectorLegState(previous, input.source, at, error),
    ...(streaks.length
      ? {
          deferredTaskStreaks: Object.fromEntries(
            streaks.slice(0, TRACKER_CONFLICT_STREAK_LIMIT).map(({ key, count }) => [key, count]),
          ),
        }
      : {}),
  }
  return { state, error, deferredReasons: streaks.map(({ reason }) => reason) }
}

export function recordTrackerCollectorState(
  result: {
    project: string
    error?: string
    skipped?: string
    deferred?: DeferredTrackerTask[]
  },
  at = new Date().toISOString(),
): string | undefined {
  if (result.skipped) return
  const source = trackerLegSource(result.project)
  let error = result.error
  try {
    const decision = trackerCollectorStreakDecision(storedState(source), { ...result, source }, at)
    error = decision.error
    if (decision.deferredReasons.length)
      console.error(
        `hub: ${source} deferred ${decision.deferredReasons.length} tasks: ${decision.deferredReasons.join('; ')}`,
      )
    storeState(decision.state)
  } catch (stateError) {
    console.error(
      `hub: ${source} collector state failed: ${stateError instanceof Error ? stateError.message : String(stateError)}`,
    )
  }
  return error
}

export function dropUnregisteredTrackerCollectorStates(
  registeredProjects: readonly string[],
): void {
  if (!registeredProjects.length) return
  const registeredSources = new Set(registeredProjects.map(trackerLegSource))
  const keys = db()
    .query<{ key: string; value: string }, [string]>(
      'SELECT key,value FROM setting WHERE key LIKE ?',
    )
    .all(`${SETTING_PREFIX}%`)
    .filter((row) => {
      const source = sourceFromSettingKey(row.key)
      return isTrackerLegSource(source) && !registeredSources.has(source)
    })
  if (!keys.length) return
  writeTransaction((conn) => {
    const remove = conn.query('DELETE FROM setting WHERE key=?')
    for (const row of keys) {
      const source = sourceFromSettingKey(row.key)
      let consecutiveFailures = 0
      try {
        consecutiveFailures = parseState(row.value).consecutiveFailures ?? 0
      } catch {}
      console.error(
        `hub: removed ${source} collector state with ${consecutiveFailures} consecutive failures`,
      )
      remove.run(row.key)
    }
  })
}

export function collectorLegStates(): CollectorLegObservation[] {
  return db()
    .query<{ key: string; value: string }, [string]>(
      'SELECT key,value FROM setting WHERE key LIKE ? ORDER BY key',
    )
    .all(`${SETTING_PREFIX}%`)
    .map((row) => {
      try {
        return parseState(row.value)
      } catch {
        return { unreadable: true, key: row.key }
      }
    })
}

export function collectorLegView(
  states: readonly CollectorLegObservation[],
  now: number,
  hostedChangeQuarantine: HostedChangeQuarantineSummary,
): { collectedAt: string | null; collectorLegs: CollectorLeg[] } {
  const collectorLegs = states.map((state): CollectorLeg => {
    const source = 'unreadable' in state ? sourceFromSettingKey(state.key) : state.source
    const project = (
      leg: Omit<CollectorLeg, 'quarantinedRows' | 'oldestQuarantinedRow'>,
    ): CollectorLeg =>
      source === 'hosted changes'
        ? {
            ...leg,
            source,
            quarantinedRows: hostedChangeQuarantine.count,
            oldestQuarantinedRow: hostedChangeQuarantine.oldest
              ? {
                  table: hostedChangeQuarantine.oldest.table,
                  constraintError: hostedChangeQuarantine.oldest.constraintError,
                  firstQuarantinedAt: hostedChangeQuarantine.oldest.firstQuarantinedAt,
                }
              : null,
          }
        : leg
    if ('unreadable' in state) {
      const unreadable = {
        source,
        lastSuccessAt: null,
        lastError: 'stored collector leg state is unreadable',
        lastErrorAt: null,
        failingSince: null,
        status: 'unreadable' as const,
        ageMs: null,
      }
      return project(unreadable)
    }
    const staleness = isTrackerLegSource(state.source)
      ? trackerCollectionStaleness(now, state.lastSuccessAt)
      : collectionStaleness(now, state.lastSuccessAt)
    const { deferredTaskStreaks: _deferredTaskStreaks, ...visible } = state
    return project({
      ...visible,
      status:
        state.failingSince !== null
          ? 'failing'
          : staleness.status === 'current'
            ? 'current'
            : 'stale',
      ageMs: staleness.ageMs,
    })
  })
  const successes = collectorLegs.flatMap((leg) =>
    leg.lastSuccessAt === null ? [] : [leg.lastSuccessAt],
  )
  return {
    collectedAt: successes.length
      ? successes.reduce((oldest, value) => (value < oldest ? value : oldest))
      : null,
    collectorLegs,
  }
}
