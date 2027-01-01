import { type Database, SQLiteError } from 'bun:sqlite'
import { HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE } from '../../shared/hosted-hub-tables.ts'
import { db, writeTransaction } from './db.ts'
import {
  applyHostedRow,
  classifyHostedChangeDelete,
  classifyHostedChangeUpsert,
  type HostedChangeFamily,
  type HostedPreparedChange,
  type HostedPreparedChangePage,
  type HostedPreparedPage,
  HostedRowDataError,
} from './hosted-change-family.ts'
import {
  clearHostedChangeQuarantine,
  hostedChangeQuarantineRows,
  recordHostedChangeQuarantine,
  retainSkippedQuarantinedChange,
} from './hosted-change-quarantine.ts'
import type { HostedAcknowledgement, HostedNote } from './hosted-notes.ts'
import { createHostedSendChangeFamily } from './hosted-send-change-family.ts'
import { createHostedTaskChangeFamily } from './hosted-task-change-family.ts'
import {
  applyHostedAcknowledgement,
  applyHostedNote,
  applyHostedNoteRows,
  completeAcknowledgementNotes,
  hostedNotePullRows,
} from './note-cache.ts'
import { notePullSpaces } from './note-project-space.ts'
import {
  HOSTED_MACHINE_TABLES,
  pendingEditSkipsPull,
  pendingHostedEdit,
  type ReconciledHostedTable,
  reconcilePulledRow,
} from './pending-hosted-edit.ts'
import { personalRecordSpace } from './personal-record-space.ts'
import { projects } from './projects.ts'
import {
  type HostedRecordChange,
  type HostedRecordChangePage,
  hostedRecordChanges,
  hostedTaskIdentity,
  type TaskFetch,
} from './task-client.ts'
import {
  type RegisteredTaskSpace,
  type TaskDestinationIdentity,
  taskProjectDestination,
} from './task-project-space.ts'

const HOSTED_NOTE_CHANGES_CURSOR_KEY = 'collect.hosted-note-changes.cursor'
const MAX_HOSTED_CHANGE_PAGES_PER_PASS = 40

type SpaceCounts = {
  spaceId: string
  upsertsChanged: number
  upsertsNoop: number
  deletesApplied: number
  deletesSkipped: number
  absentParentSkipped: number
  resets: number
  outsidePullSetSkipped?: number
}
export type HostedChangeLegReport = Omit<SpaceCounts, 'spaceId'> & {
  spaces: SpaceCounts[]
  reportAbsentParentSkips?: true
}
export type HostedChangesReport = {
  families: Array<{ name: string; report: HostedChangeLegReport }>
}
type PullOptions = {
  baseUrl?: string
  token?: string | null
  fetch?: TaskFetch
  registeredProjects?: readonly RegisteredTaskSpace[]
  personalSpaceId?: string
}

const emptyCounts = (spaceId: string): SpaceCounts => ({
  spaceId,
  upsertsChanged: 0,
  upsertsNoop: 0,
  deletesApplied: 0,
  deletesSkipped: 0,
  absentParentSkipped: 0,
  resets: 0,
})
function sumCounts(spaces: SpaceCounts[], reportAbsentParentSkips: boolean): HostedChangeLegReport {
  const totals = spaces.reduce<HostedChangeLegReport>(
    (totals, space) => ({
      upsertsChanged: totals.upsertsChanged + space.upsertsChanged,
      upsertsNoop: totals.upsertsNoop + space.upsertsNoop,
      deletesApplied: totals.deletesApplied + space.deletesApplied,
      deletesSkipped: totals.deletesSkipped + space.deletesSkipped,
      absentParentSkipped: totals.absentParentSkipped + space.absentParentSkipped,
      resets: totals.resets + space.resets,
      outsidePullSetSkipped:
        (totals.outsidePullSetSkipped ?? 0) + (space.outsidePullSetSkipped ?? 0),
      spaces,
    }),
    {
      upsertsChanged: 0,
      upsertsNoop: 0,
      deletesApplied: 0,
      deletesSkipped: 0,
      absentParentSkipped: 0,
      resets: 0,
      spaces,
    },
  )
  return reportAbsentParentSkips ? { ...totals, reportAbsentParentSkips: true } : totals
}
export function hostedChangeLegLine(report: HostedChangeLegReport): string {
  return report.spaces
    .map(
      (space) =>
        `${space.spaceId} ${space.upsertsChanged} changed, ${space.upsertsNoop} no-op, ${space.deletesApplied} deleted, ${space.deletesSkipped} skipped, ${
          report.reportAbsentParentSkips
            ? `${space.absentParentSkipped} absent-parent skipped, `
            : ''
        }${space.resets} reset`,
    )
    .join('; ')
}

function applyDelete(conn: Database, change: HostedPreparedChange, family: HostedChangeFamily) {
  if (Object.hasOwn(HOSTED_MACHINE_TABLES, change.table))
    return reconcilePulledRow(conn, {
      table: change.table as ReconciledHostedTable,
      id: change.id,
      operation: 'delete',
      current: () => family.machineRow(conn, change.table, change.id),
      apply: () => {},
      remove: () =>
        change.row
          ? family.apply(conn, change.table, change.row)
          : family.delete(conn, change.table, change.id),
    })
  family.delete(conn, change.table, change.id)
  return { kind: 'deleted' as const }
}

function applyDeleteChange(
  conn: Database,
  change: HostedPreparedChange,
  spaceId: string,
  family: HostedChangeFamily,
  counts: SpaceCounts,
): boolean {
  const decision = classifyHostedChangeDelete(
    family.rowSpace(conn, change.table, change.id),
    spaceId,
  )
  if (decision === 'skip') {
    counts.deletesSkipped += 1
    return false
  }
  const reconciled = applyDelete(conn, change, family)
  if (reconciled.kind === 'skipped') {
    counts.deletesSkipped += 1
    return false
  }
  counts.deletesApplied += 1
  return true
}

function applyOneChangeUnchecked(
  conn: Database,
  change: HostedPreparedChange,
  spaceId: string,
  family: HostedChangeFamily,
  counts: SpaceCounts,
): boolean | 'pending-edit' {
  if (!family.accepts(change.table)) return false
  if (
    change.op === 'upsert' &&
    Object.hasOwn(HOSTED_MACHINE_TABLES, change.table) &&
    (change.row as { deleted_at?: string | null } | undefined)?.deleted_at
  ) {
    return applyDeleteChange(conn, { ...change, op: 'delete' }, spaceId, family, counts)
  }
  const pending = pendingHostedEdit(conn, change.table, change.id)
  if (change.op !== 'delete' && pendingEditSkipsPull(pending)) {
    counts.upsertsNoop += 1
    return 'pending-edit'
  }
  if (change.op === 'delete') {
    return applyDeleteChange(conn, change, spaceId, family, counts)
  }
  if (change.row === undefined) {
    counts.upsertsNoop += 1
    return false
  }
  const reconciled = Object.hasOwn(HOSTED_MACHINE_TABLES, change.table)
    ? reconcilePulledRow(conn, {
        table: change.table as ReconciledHostedTable,
        id: change.id,
        operation: 'upsert',
        current: () => family.machineRow(conn, change.table, change.id),
        apply: () => family.apply(conn, change.table, change.row!),
        remove: () => family.delete(conn, change.table, change.id),
      })
    : (() => {
        const before = family.machineRow(conn, change.table, change.id)
        family.apply(conn, change.table, change.row!)
        return {
          kind: 'upserted' as const,
          before,
          after: family.machineRow(conn, change.table, change.id),
        }
      })()
  if (reconciled.kind === 'skipped') {
    counts.upsertsNoop += 1
    return false
  }
  const { before, after } = reconciled
  const decision = classifyHostedChangeUpsert(before, after)
  if (decision.kind === 'no-op') counts.upsertsNoop += 1
  else counts.upsertsChanged += 1
  return true
}

function applyOneChange(
  conn: Database,
  change: HostedPreparedChange,
  spaceId: string,
  family: HostedChangeFamily,
  counts: SpaceCounts,
): boolean | 'pending-edit' {
  return applyHostedRow(family.failureLabel, change.table, change.id, () =>
    applyOneChangeUnchecked(conn, change, spaceId, family, counts),
  )
}

const NOTE_TABLES = 'hub_note,hub_note_acknowledgement'
const isNoteTable = (table: string) =>
  table === 'hub_note' || table === HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE
const machineTable = (table: string) => (table === 'hub_note' ? 'note' : 'note_acknowledgement')

function noteSnapshotActions(snapshot: Awaited<ReturnType<typeof hostedNotePullRows>>) {
  return [
    ...snapshot.notes.map((row) => ({
      change: {
        table: 'hub_note',
        id: row.id,
        op: row.deleted_at ? ('delete' as const) : ('upsert' as const),
        row,
      },
      apply: (conn: Database) => {
        applyHostedNote(conn, row)
        return true
      },
    })),
    ...snapshot.acknowledgements.map((row) => ({
      change: {
        table: HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE,
        id: row.id,
        op: row.deleted_at ? ('delete' as const) : ('upsert' as const),
        row,
      },
      apply: (conn: Database) => {
        applyHostedAcknowledgement(conn, row)
        return true
      },
    })),
    ...snapshot.projectCounters.map((counter) => ({
      change: {
        table: 'hub_note_counter',
        id: counter.project,
        op: 'upsert' as const,
        row: counter as never,
      },
      apply: (conn: Database) => {
        applyHostedNoteRows(conn, {
          notes: [],
          acknowledgements: [],
          projectCounters: [counter],
        })
        return true
      },
    })),
  ]
}

function noteFamily(
  registered: readonly RegisteredTaskSpace[],
  identity: TaskDestinationIdentity,
): HostedChangeFamily {
  const projectSpace = (project: string) => {
    const destination = taskProjectDestination(project, registered, identity)
    return 'destinationSpaceId' in destination ? destination.destinationSpaceId : null
  }
  return {
    cursorPrefix: HOSTED_NOTE_CHANGES_CURSOR_KEY,
    tables: NOTE_TABLES,
    spaces: notePullSpaces,
    fullPull: async (cursor, options) => {
      const snapshot = await hostedNotePullRows(cursor, options)
      return {
        cursor: snapshot.cursor,
        more: snapshot.more ?? false,
        apply: noteSnapshotActions(snapshot),
      }
    },
    preparePage: async (page, options) => {
      const noteChanges = page.changes
        .filter((change) => change.table === 'hub_note')
        .map((change) => ({
          id: change.id,
          deleted:
            change.op === 'delete' || Boolean((change.row as HostedNote | undefined)?.deleted_at),
        }))
      const acknowledgements = page.changes
        .filter(
          (change) => change.table === HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE && change.op === 'upsert',
        )
        .map((change) => change.row as HostedAcknowledgement)
      const fetched = await completeAcknowledgementNotes(noteChanges, acknowledgements, options)
      return {
        apply: fetched.map((note) => ({
          change: { table: 'hub_note', id: note.id, op: 'upsert' as const, row: note },
          apply: (conn: Database) => {
            applyHostedNote(conn, note)
            return true
          },
        })),
        skippedForAbsentParent: new Set<string>(),
      }
    },
    tableOrder: (table) => (table === 'hub_note' ? 0 : 1),
    accepts: isNoteTable,
    machineRow: (conn, table, id) =>
      conn
        .query<Record<string, unknown>, [string]>(
          `SELECT * FROM ${machineTable(table)} WHERE record_id=?`,
        )
        .get(id) ?? null,
    rowSpace: (conn, table, id) => {
      const project =
        table === 'hub_note'
          ? conn
              .query<{ project: string }, [string]>('SELECT project FROM note WHERE record_id=?')
              .get(id)?.project
          : conn
              .query<{ project: string }, [string]>(
                'SELECT n.project FROM note_acknowledgement a JOIN note n ON n.record_id=a.note_record_id WHERE a.record_id=?',
              )
              .get(id)?.project
      return project ? projectSpace(project) : null
    },
    apply: (conn, table, row) => {
      if (table === 'hub_note') applyHostedNote(conn, row as HostedNote)
      else applyHostedAcknowledgement(conn, row as HostedAcknowledgement)
    },
    delete: (conn, table, id) =>
      conn.query(`DELETE FROM ${machineTable(table)} WHERE record_id=?`).run(id),
    failureLabel: 'hosted note change',
  }
}

const FEED_CURSOR = 'collect.hosted-record-changes.cursor'
const FEED_SPACES = 'collect.hosted-record-changes.spaces'
const FEED_PENDING = 'collect.hosted-record-changes.pending'
type FamilyName = 'task' | 'note' | 'send'
type FeedFamily = { name: FamilyName; family: HostedChangeFamily; spaces: string[] }

const setting = (key: string): string | undefined =>
  db().query<{ value: string }, [string]>('SELECT value FROM setting WHERE key=?').get(key)?.value
const transactionSetting = (conn: Database, key: string): string | undefined =>
  conn.query<{ value: string }, [string]>('SELECT value FROM setting WHERE key=?').get(key)?.value
const putSetting = (conn: Database, key: string, value: string) =>
  conn
    .query(
      'INSERT INTO setting(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    )
    .run(key, value)
const jsonSetting = <T>(key: string, fallback: T): T => {
  try {
    return JSON.parse(setting(key) ?? '') as T
  } catch {
    return fallback
  }
}
const pair = (name: FamilyName, space: string) => `${name}:${space}`
const snapshotCursorKey = (feed: FeedFamily, space: string) =>
  `collect.hosted-record-changes.snapshot.${feed.name}.${space}`

function rowDataError(cause: unknown): Error | null {
  let current = cause
  const seen = new Set<unknown>()
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current)
    if (current instanceof HostedRowDataError) return current
    if (current instanceof SQLiteError && current.code?.startsWith('SQLITE_CONSTRAINT'))
      return current
    current = current.cause
  }
  return null
}

function applyFeedChange(
  conn: Database,
  feed: FeedFamily,
  change: HostedRecordChange,
  counts: SpaceCounts,
) {
  return applyQuarantinableRow(conn, feed.name, change.space, change, (rowConn) =>
    applyOneChange(rowConn, change, change.space, feed.family, counts),
  )
}

function applyQuarantinableRow(
  conn: Database,
  feed: FamilyName,
  space: string,
  change: HostedPreparedChange,
  apply: (conn: Database) => boolean | 'pending-edit',
) {
  conn.exec('SAVEPOINT hosted_change_row')
  try {
    const result = apply(conn)
    const retained =
      result === 'pending-edit' ? retainSkippedQuarantinedChange(conn, feed, space, change) : false
    if (result !== 'pending-edit') clearHostedChangeQuarantine(conn, feed, space, change)
    conn.exec('RELEASE SAVEPOINT hosted_change_row')
    if (retained) return 'quarantined'
    return result === true ? 'applied' : 'skipped'
  } catch (cause) {
    const constraint = rowDataError(cause)
    conn.exec('ROLLBACK TO SAVEPOINT hosted_change_row')
    if (!constraint) {
      conn.exec('RELEASE SAVEPOINT hosted_change_row')
      throw cause
    }
    recordHostedChangeQuarantine(conn, feed, space, change, constraint.message)
    conn.exec('RELEASE SAVEPOINT hosted_change_row')
    return 'quarantined'
  }
}

function feedFamilies(
  registered: readonly RegisteredTaskSpace[],
  identity: TaskDestinationIdentity,
  personalSpaceId: string | null,
): FeedFamily[] {
  const values: Array<[FamilyName, HostedChangeFamily]> = [
    ['task', createHostedTaskChangeFamily(registered, identity)],
    ['note', noteFamily(registered, identity)],
  ]
  if (personalSpaceId)
    values.push(['send', createHostedSendChangeFamily(registered, identity, personalSpaceId)])
  return values.map(([name, family]) => ({
    name,
    family,
    spaces: family.spaces(registered, identity),
  }))
}

async function runFullPull(feed: FeedFamily, space: string, shared: PullOptions) {
  const key = snapshotCursorKey(feed, space)
  const beganKey = `${key}.began`
  let cursor = setting(key) ?? null
  // Unknown for a pull resumed from a cursor stored without it; that pull drops nothing.
  const began = cursor === null ? new Date().toISOString() : setting(beganKey)
  for (;;) {
    const page = await feed.family.fullPull(cursor, {
      ...shared,
      recordSpace: space,
      tables: feed.family.tables,
    })
    if (page.more && page.cursor === cursor)
      throw new Error('hosted snapshot cursor did not advance')
    writeTransaction((conn) => {
      for (const action of page.apply)
        applyQuarantinableRow(conn, feed.name, space, action.change, action.apply)
      if (page.more) {
        putSetting(conn, key, page.cursor)
        if (began) putSetting(conn, beganKey, began)
        return
      }
      conn.query('DELETE FROM setting WHERE key IN (?,?)').run(key, beganKey)
      if (began) feed.family.fullPullCompleted?.(conn, space, began)
    })
    cursor = page.cursor
    if (!page.more) return
  }
}

function countFor(counts: Map<string, SpaceCounts>, name: FamilyName, space: string) {
  const key = pair(name, space)
  let value = counts.get(key)
  if (!value) {
    value = emptyCounts(space)
    value.outsidePullSetSkipped = 0
    counts.set(key, value)
  }
  return value
}

function pageFor(changes: HostedRecordChange[]): HostedPreparedChangePage {
  return { changes }
}

function applyPreparedRows(
  conn: Database,
  feed: FeedFamily,
  prepared: ReadonlyMap<string, HostedPreparedPage>,
): Set<string> {
  const quarantinedDependents = new Set<string>()
  for (const space of feed.spaces) {
    for (const action of prepared.get(pair(feed.name, space))!.apply) {
      if (
        applyQuarantinableRow(conn, feed.name, space, action.change, action.apply) !== 'quarantined'
      )
        continue
      for (const dependent of action.skipOnQuarantine ?? []) quarantinedDependents.add(dependent)
    }
  }
  return quarantinedDependents
}

async function applyFeedPage(
  response: HostedRecordChangePage,
  after: string,
  families: FeedFamily[],
  pending: Set<string>,
  counts: Map<string, SpaceCounts>,
  shared: PullOptions,
  remembered: Record<string, string[]>,
) {
  const prepared = new Map<string, HostedPreparedPage>()
  const subsets = new Map<FamilyName, HostedRecordChange[]>()
  for (const feed of families) {
    const subset: HostedRecordChange[] = []
    for (const change of response.changes.filter((entry) => feed.family.accepts(entry.table))) {
      if (!feed.spaces.includes(change.space)) {
        countFor(counts, feed.name, change.space).outsidePullSetSkipped! += 1
      } else subset.push(change)
    }
    subsets.set(feed.name, subset)
    for (const space of feed.spaces) {
      const spaceSubset = subset.filter((change) => change.space === space)
      prepared.set(
        pair(feed.name, space),
        (await feed.family.preparePage?.(pageFor(spaceSubset), {
          ...shared,
          recordSpace: space,
          tables: feed.family.tables,
        })) ?? { apply: [], skippedForAbsentParent: new Set() },
      )
    }
  }
  writeTransaction((conn) => {
    if (transactionSetting(conn, FEED_CURSOR) !== after)
      throw new Error(
        'hosted change cursor changed while applying a page; another collector is writing this store',
      )
    for (const feed of families) {
      const quarantinedParentDependents = applyPreparedRows(conn, feed, prepared)
      const ordered = subsets
        .get(feed.name)!
        .map((change, index) => ({ change, index }))
        .sort(
          (a, b) =>
            feed.family.tableOrder(a.change.table) - feed.family.tableOrder(b.change.table) ||
            a.index - b.index,
        )
      for (const { change } of ordered) {
        const familyCounts = countFor(counts, feed.name, change.space)
        const prep = prepared.get(pair(feed.name, change.space))!
        const outcome = applyFeedChange(conn, feed, change, familyCounts)
        const child = `${change.table}:${change.id}`
        if (
          outcome === 'skipped' &&
          (prep.skippedForAbsentParent.has(child) || quarantinedParentDependents.has(child))
        ) {
          familyCounts.absentParentSkipped += 1
          pending.add(pair(feed.name, change.space))
        }
      }
    }
    putSetting(conn, FEED_PENDING, JSON.stringify([...pending].sort()))
    putSetting(conn, FEED_SPACES, JSON.stringify(remembered))
    putSetting(conn, FEED_CURSOR, response.cursor)
  })
}

type FeedPass = {
  shared: PullOptions
  families: FeedFamily[]
  remembered: Record<string, string[]>
  pending: Set<string>
  counts: Map<string, SpaceCounts>
  cursor: string | undefined
  preparationFailures: string[]
}

/** Pairs owed a full pull: still pending, or new to the pull set. */
function pendingPulls(families: FeedFamily[], previous: Record<string, string[]>): Set<string> {
  const validPairs = new Set(
    families.flatMap((feed) => feed.spaces.map((space) => pair(feed.name, space))),
  )
  const pending = new Set(
    jsonSetting<string[]>(FEED_PENDING, []).filter((value) => validPairs.has(value)),
  )
  for (const feed of families)
    for (const space of feed.spaces)
      if (!(previous[feed.name] ?? []).includes(space)) pending.add(pair(feed.name, space))
  return pending
}

async function prepareFeedPass(options: PullOptions): Promise<FeedPass> {
  const shared = { baseUrl: options.baseUrl, token: options.token, fetch: options.fetch }
  const identity = await hostedTaskIdentity(shared)
  if (identity.capabilities?.recordChanges !== true)
    throw new Error(
      'the hosted hub does not serve the record change feed; release the hosted hub at or after the version that does',
    )
  const registered = options.registeredProjects ?? projects()
  let personalSpaceId: string | null = options.personalSpaceId ?? null
  const preparationFailures: string[] = []
  if (!personalSpaceId) {
    try {
      personalSpaceId = await personalRecordSpace(shared)
    } catch (cause) {
      preparationFailures.push(`send: ${cause instanceof Error ? cause.message : String(cause)}`)
    }
  }
  const families = feedFamilies(registered, identity, personalSpaceId)
  const previous = jsonSetting<Record<string, string[]>>(FEED_SPACES, {})
  const remembered = Object.fromEntries(families.map((feed) => [feed.name, feed.spaces]))
  const pending = pendingPulls(families, previous)
  return {
    shared,
    families,
    remembered,
    pending,
    counts: new Map(),
    cursor: setting(FEED_CURSOR),
    preparationFailures,
  }
}

async function establishFeedCursor(pass: FeedPass) {
  if (pass.cursor) return
  const reset = await hostedRecordChanges(undefined, pass.shared)
  if (!('reset' in reset))
    throw new Error('hosted change feed did not provide a reset cursor for an uninitialized cache')
  pass.cursor = reset.reset.cursor
  pass.pending.clear()
  for (const feed of pass.families)
    for (const space of feed.spaces) {
      pass.pending.add(pair(feed.name, space))
      countFor(pass.counts, feed.name, space).resets += 1
    }
}

async function runPendingPulls(pass: FeedPass): Promise<string[]> {
  const failures: string[] = []
  for (const value of [...pass.pending]) {
    const split = value.indexOf(':')
    const name = value.slice(0, split) as FamilyName
    const space = value.slice(split + 1)
    const feed = pass.families.find((item) => item.name === name)!
    try {
      await runFullPull(feed, space, pass.shared)
      pass.pending.delete(value)
      writeTransaction((conn) =>
        putSetting(conn, FEED_PENDING, JSON.stringify([...pass.pending].sort())),
      )
    } catch (cause) {
      failures.push(`${value}: ${cause instanceof Error ? cause.message : String(cause)}`)
    }
  }
  return failures
}

function storeInitialFeedState(pass: FeedPass) {
  if (setting(FEED_CURSOR) !== undefined) return
  writeTransaction((conn) => {
    putSetting(conn, FEED_PENDING, JSON.stringify([...pass.pending].sort()))
    putSetting(conn, FEED_SPACES, JSON.stringify(pass.remembered))
    putSetting(conn, FEED_CURSOR, pass.cursor!)
  })
}

async function followFeed(pass: FeedPass): Promise<'done' | 'reset'> {
  for (let page = 0; page < MAX_HOSTED_CHANGE_PAGES_PER_PASS; page++) {
    const response = await hostedRecordChanges(pass.cursor!, pass.shared)
    if ('reset' in response) {
      writeTransaction((conn) => {
        conn.query('DELETE FROM setting WHERE key IN (?,?)').run(FEED_CURSOR, FEED_PENDING)
      })
      pass.cursor = undefined
      return 'reset'
    }
    await applyFeedPage(
      response,
      pass.cursor!,
      pass.families,
      pass.pending,
      pass.counts,
      pass.shared,
      pass.remembered,
    )
    pass.cursor = response.cursor
    if (!response.more) return 'done'
  }
  return 'done'
}

function finishFeed(pass: FeedPass): HostedChangesReport {
  writeTransaction((conn) => {
    for (const feed of pass.families) feed.family.finish?.(conn)
  })
  return {
    families: pass.families.map((feed) => ({
      name: feed.name,
      report: sumCounts(
        [...pass.counts.entries()]
          .filter(([key]) => key.startsWith(`${feed.name}:`))
          .map(([, counts]) => counts),
        feed.family.reportAbsentParentSkips === true,
      ),
    })),
  }
}

const MAX_QUARANTINE_RETRIES_PER_PASS = 256

function quarantineRetries(pass: FeedPass) {
  return hostedChangeQuarantineRows(db())
    .flatMap((row) => {
      const feed = pass.families.find(
        (entry) => entry.name === row.feed && entry.spaces.includes(row.spaceId),
      )
      return feed ? [{ row, feed }] : []
    })
    .sort((a, b) => a.row.lastQuarantinedAt.localeCompare(b.row.lastQuarantinedAt))
    .slice(0, MAX_QUARANTINE_RETRIES_PER_PASS)
    .sort(
      (a, b) =>
        a.feed.name.localeCompare(b.feed.name) ||
        a.feed.family.tableOrder(a.row.table) - b.feed.family.tableOrder(b.row.table),
    )
}

function retryQuarantinedRows(pass: FeedPass, candidates: ReturnType<typeof quarantineRetries>) {
  if (!candidates.length) return
  writeTransaction((conn) => {
    const sightings = new Map(
      hostedChangeQuarantineRows(conn).map((row) => [row.id, row.sightings]),
    )
    for (const { row, feed } of candidates) {
      if (sightings.get(row.id) !== row.sightings) continue
      const change = JSON.parse(row.rawChange) as HostedPreparedChange
      const counts = countFor(pass.counts, feed.name, row.spaceId)
      applyQuarantinableRow(conn, feed.name, row.spaceId, change, (rowConn) =>
        applyOneChange(rowConn, change, row.spaceId, feed.family, counts),
      )
    }
  })
}

export async function pullHostedChanges(options: PullOptions = {}): Promise<HostedChangesReport> {
  const pass = await prepareFeedPass(options)
  const candidates = quarantineRetries(pass)
  let restarted = false
  for (;;) {
    await establishFeedCursor(pass)
    const failures = [...pass.preparationFailures, ...(await runPendingPulls(pass))]
    storeInitialFeedState(pass)
    if ((await followFeed(pass)) === 'reset') {
      if (restarted) throw new Error('hosted change feed reset more than once in one pass')
      restarted = true
      continue
    }
    retryQuarantinedRows(pass, candidates)
    const result = finishFeed(pass)
    if (failures.length) throw new Error(`hosted full pulls failed: ${failures.join('; ')}`)
    return result
  }
}

export async function pullHostedNoteChanges(options: PullOptions = {}): Promise<void> {
  const shared = { baseUrl: options.baseUrl, token: options.token, fetch: options.fetch }
  const identity = await hostedTaskIdentity(shared)
  const registered = options.registeredProjects ?? projects()
  const family = noteFamily(registered, identity)
  const feed: FeedFamily = {
    name: 'note',
    family,
    spaces: family.spaces(registered, identity),
  }
  for (const space of feed.spaces) await runFullPull(feed, space, shared)
}

export function hostedChangesLines(report: HostedChangesReport): string {
  return report.families
    .map(({ name, report: family }) =>
      family.spaces
        .map((space) => {
          const values = [
            space.upsertsChanged ? `${space.upsertsChanged} changed` : '',
            space.upsertsNoop ? `${space.upsertsNoop} no-op` : '',
            space.deletesApplied ? `${space.deletesApplied} deleted` : '',
            space.deletesSkipped ? `${space.deletesSkipped} skipped` : '',
            space.absentParentSkipped ? `${space.absentParentSkipped} absent-parent skipped` : '',
            space.resets ? `${space.resets} reset` : '',
            space.outsidePullSetSkipped
              ? `${space.outsidePullSetSkipped} outside-pull-set skipped`
              : '',
          ].filter(Boolean)
          return values.length ? `${space.spaceId} ${values.join(', ')}` : ''
        })
        .filter(Boolean)
        .map((line) => `${name}: ${line}`)
        .join('\n'),
    )
    .filter(Boolean)
    .join('\n')
}
