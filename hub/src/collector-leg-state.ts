// concern: collector leg health
/** Persists collector-leg outcomes and projects their freshness for public read surfaces. */

import type { CollectorLegHealth } from '@bottega/hub-views/work-summary'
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

export function recordCollectorLegFailure(
  source: string,
  error: string,
  at: string,
): { logFailure: boolean } {
  const previous = storedState(source)
  storeState({
    source,
    lastSuccessAt: previous?.lastSuccessAt ?? null,
    lastError: error,
    lastErrorAt: at,
    failingSince: previous?.failingSince ?? at,
    consecutiveFailures: (previous?.consecutiveFailures ?? 0) + 1,
  })
  return { logFailure: previous?.failingSince == null || previous.lastError !== error }
}

export function recordCollectorLegSuccess(source: string, at: string): { logRecovery: boolean } {
  const previous = storedState(source)
  storeState({
    source,
    lastSuccessAt: at,
    lastError: previous?.lastError ?? null,
    lastErrorAt: previous?.lastErrorAt ?? null,
    failingSince: null,
    consecutiveFailures: 0,
  })
  return { logRecovery: previous?.failingSince != null }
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
    const previous = storedState(source)
    const deferred = [...new Map(result.deferred?.map((task) => [task.key, task])).values()]
    const streaks = deferred
      .map(({ key, reason }) => {
        const count = previous?.deferredTaskStreaks?.[key]
        return { key, reason, count: Number.isInteger(count) ? count! + 1 : 1 }
      })
      .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
    const recurring = streaks.filter(({ count }) => count >= TRACKER_CONFLICT_FAILURE_PASSES)
    error =
      [error, ...recurring.map(({ reason }) => reason)].filter(Boolean).join('; ') || undefined
    if (streaks.length)
      console.error(
        `hub: ${source} deferred ${streaks.length} tasks: ${streaks.map(({ reason }) => reason).join('; ')}`,
      )
    storeState({
      source,
      lastSuccessAt: error ? (previous?.lastSuccessAt ?? null) : at,
      lastError: error ?? previous?.lastError ?? null,
      lastErrorAt: error ? at : (previous?.lastErrorAt ?? null),
      failingSince: error ? (previous?.failingSince ?? at) : null,
      consecutiveFailures: error ? (previous?.consecutiveFailures ?? 0) + 1 : 0,
      ...(streaks.length
        ? {
            deferredTaskStreaks: Object.fromEntries(
              streaks.slice(0, TRACKER_CONFLICT_STREAK_LIMIT).map(({ key, count }) => [key, count]),
            ),
          }
        : {}),
    })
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
): { collectedAt: string | null; collectorLegs: CollectorLegHealth[] } {
  const collectorLegs = states.map((state): CollectorLegHealth => {
    if ('unreadable' in state) {
      return {
        source: sourceFromSettingKey(state.key),
        lastSuccessAt: null,
        lastError: 'stored collector leg state is unreadable',
        lastErrorAt: null,
        failingSince: null,
        status: 'unreadable',
        ageMs: null,
      }
    }
    const staleness = isTrackerLegSource(state.source)
      ? trackerCollectionStaleness(now, state.lastSuccessAt)
      : collectionStaleness(now, state.lastSuccessAt)
    const quarantine =
      state.source === 'hosted changes'
        ? {
            quarantinedRows: hostedChangeQuarantine.count,
            oldestQuarantinedRow: hostedChangeQuarantine.oldest
              ? {
                  table: hostedChangeQuarantine.oldest.table,
                  constraintError: hostedChangeQuarantine.oldest.constraintError,
                  firstQuarantinedAt: hostedChangeQuarantine.oldest.firstQuarantinedAt,
                }
              : null,
          }
        : {}
    const { deferredTaskStreaks: _deferredTaskStreaks, ...visible } = state
    return {
      ...visible,
      status:
        state.failingSince !== null
          ? 'failing'
          : staleness.status === 'current'
            ? 'current'
            : 'stale',
      ageMs: staleness.ageMs,
      ...quarantine,
    }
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
