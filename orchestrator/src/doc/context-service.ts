// concern: context-service
/** Owns context item reads and mutations over the document store. */
import type { Database } from 'bun:sqlite'
import {
  type ContextHolderKind,
  type ContextItemKind,
  splitContextHolder,
  survivesBulkRemoval,
} from '../../../shared/context-item-vocabulary.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { withholdSecretShapedDetail } from '../../../shared/secret-shaped.ts'
import { db, sessionId, writableDb } from '../database/db.ts'
import { applyRecordWriteAuthority } from '../record/record-write-authority.ts'
import { passRefusal } from '../refusal-override/refusal-override-pass.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'
import { openProjectFlows } from '../workflow/current-flow.ts'
import { openKeylessCursorsForSession } from '../workflow/workflow-cursor-list.ts'
import type { HubTaskReference } from '../workflow/workflow-task-reference.ts'
import { contextCursorWarning } from './context-cursor-warning-decision.ts'
import { hostedContextItemClient } from './context-item-hosted-client.ts'
import {
  type CataloguedContextItem,
  getContextItem,
  listContextHolders,
  listContextItems,
  removeLocalContextHolder,
  removeLocalContextItem,
  setLocalContextItem,
} from './context-item-store.ts'
import {
  assertContextDropAllowed,
  assertContextSetAllowed,
  contextCursorOwner,
  lookupContextTask,
  resolveContextTaskWithChildren,
  resolvedPointerTarget,
  taskProfile,
} from './context-write-adapter.ts'
import {
  type ContextTaskIdentity,
  ContextWriteRefusalError,
  holderOwnershipRefusal,
} from './doc-context-write.ts'
import { contextTaskOwner, hostedDocClient } from './doc-hosted-client.ts'
import { listDocsStore } from './doc-read-store.ts'
import { parseResumeFrontmatter } from './doc-resume-frontmatter.ts'
import { latestStoredDocAuthorSession } from './doc-revision-store.ts'
import { cursorContextHolder, taskContextHolder } from './doc-subjects.ts'
import { assertWorkerDocStoreWriteAllowed } from './doc-write-guard.ts'

export type ContextHolderSelection = {
  task?: string
  session?: string
  cursor?: string
  cursorProject?: string
}

type ResolvedContextHolder = {
  holder: string
  task: ContextTaskIdentity | null
  children: HubTaskReference[]
}

type CursorTask = { project: string; taskKey: string | null }
type TaskParent = { key: string; project: string; parent_key?: string | null }

async function cachedCursorTask(
  cache: Map<string, TaskParent | null>,
  project: string,
  key: string,
  lookup: (project: string, key: string) => Promise<TaskParent | null>,
): Promise<TaskParent | null> {
  const scopedKey = `${project}\0${key}`
  if (cache.has(scopedKey)) return cache.get(scopedKey) ?? null
  const task = await lookup(project, key)
  cache.set(scopedKey, task)
  return task
}

/** Read only the ancestor chains needed to decide whether an open cursor carries a task. */
export async function cursorAncestorTasks(input: {
  task: { key: string; project: string }
  openCursors: readonly CursorTask[]
  lookup(project: string, key: string): Promise<TaskParent | null>
}): Promise<TaskParent[]> {
  if (
    input.openCursors.some(
      (cursor) => cursor.project === input.task.project && cursor.taskKey === input.task.key,
    )
  )
    return []

  const cache = new Map<string, TaskParent | null>()
  const tasks = new Map<string, TaskParent>()
  for (const cursor of input.openCursors) {
    if (cursor.project !== input.task.project || !cursor.taskKey) continue
    let key: string | null = cursor.taskKey
    const visited = new Set<string>()
    while (key && !visited.has(key)) {
      visited.add(key)
      if (key === input.task.key) return [...tasks.values()]
      const scopedKey = `${cursor.project}\0${key}`
      const task = await cachedCursorTask(cache, cursor.project, key, input.lookup)
      if (!task) break
      tasks.set(scopedKey, task)
      key = task.parent_key ?? null
    }
  }
  return [...tasks.values()]
}

async function resolveContextHolder(
  selection: ContextHolderSelection,
): Promise<ResolvedContextHolder> {
  if (selection.task && selection.session) throw new Error('use --task or --session, not both')
  if (selection.cursor && (selection.task || selection.session))
    throw new Error('select exactly one context holder')
  if (selection.cursor)
    return { holder: cursorContextHolder(selection.cursor), task: null, children: [] }
  if (selection.task) {
    const resolved = await resolveContextTaskWithChildren(selection.task)
    return {
      holder: taskContextHolder(resolved.task.record_id),
      task: resolved.task,
      children: resolved.children,
    }
  }
  const owner = selection.session ?? sessionId()
  if (!owner) throw new Error('no caller session; pass --task KEY or --session ID')
  return { holder: `session:${owner}`, task: null, children: [] }
}

async function taskCursorWarning(task: ContextTaskIdentity): Promise<string | null> {
  try {
    const cursors = await openProjectFlows(db(), task.project)
    const openCursors = cursors.map((cursor) => ({
      project: cursor.project,
      taskKey: cursor.workflow_key || null,
    }))
    const cursorAncestors = await cursorAncestorTasks({
      task,
      openCursors,
      lookup: lookupContextTask,
    })
    return contextCursorWarning({
      task,
      tasks: cursorAncestors,
      openCursors,
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return `warning: cursor check unavailable: ${withholdSecretShapedDetail(detail)}; the item was written, and rerunning the same context set once the store answers repeats the check`
  }
}

export async function getContext(selection: ContextHolderSelection, spaceId?: string) {
  const { holder, task, children } = await resolveContextHolder(selection)
  const profile = task ? taskProfile(task.key, children) : 'session'
  const cursors = selection.session
    ? await openKeylessCursorsForSession(selection.session, db(), spaceId)
    : []
  const addresses = [
    task ? { holder, owner: { kind: 'task' as const, projectName: task.project } } : holder,
    ...cursors.map((cursor) => cursorContextHolder(cursor.record_id)),
  ]
  const batchedItems = await listContextItems(addresses)
  const items = batchedItems.filter((item) => item.holder === holder)
  const cursorHolders = cursors.map((cursor) => {
    const cursorHolder = cursorContextHolder(cursor.record_id)
    return {
      cursor: cursor.number,
      project: cursor.project,
      workflow: cursor.workflow_slug,
      mode: cursor.mode_slug,
      holder: cursorHolder,
      items: batchedItems.filter((item) => item.holder === cursorHolder),
    }
  })
  return {
    holder,
    task: task?.key ?? null,
    profile,
    items,
    cursorHolders,
  }
}

/** Reads one item's current revision on a resolved holder for compare-and-set writes. */
export async function contextItemRevision(
  selection: ContextHolderSelection & { id: string },
): Promise<string | undefined> {
  const { holder, task } = await resolveContextHolder(selection)
  return (
    await getContextItem(
      holder,
      selection.id,
      db(),
      task
        ? contextTaskOwner({ project: task.project })
        : selection.cursorProject
          ? { kind: 'project', name: selection.cursorProject }
          : undefined,
    )
  )?.revision
}

export async function sessionContextItems(session: string, database: Database) {
  const holder = `session:${session}`
  return listContextItems(holder, database)
}

/**
 * Removes every item on a task holder except its rulings; a ruling is deleted only by id.
 * A whole-holder clear is not blocked by required kinds.
 */
export async function clearTaskContext(input: { task: string }) {
  assertWorkerDocStoreWriteAllowed('clearTaskContext')
  const { holder, task } = await resolveContextHolder(input)
  if (!task) throw new Error('task context clear requires --task')
  const result = await clearTaskHolderForLifecycle({
    holderId: task.record_id,
    project: task.project,
    dryRun: false,
  })
  return {
    holder,
    task: task.key,
    removed: result.removed,
    alreadyAbsent: result.alreadyAbsent,
  }
}

/** Clears one task holder by durable identity for lifecycle cleanup. */
export async function clearTaskHolderForLifecycle(input: {
  holderId: string
  project: string
  dryRun: boolean
}) {
  assertWorkerDocStoreWriteAllowed('clearTaskHolderForLifecycle')
  return removeHolderItemsExceptRulings({
    holder: taskContextHolder(input.holderId),
    listOwner: { kind: 'task', projectName: input.project },
    writeOwner: contextTaskOwner({ project: input.project }),
    dryRun: input.dryRun,
  })
}

/** Removes a finished or abandoned cursor's items except its rulings. */
export async function removeCursorContextForLifecycle(input: {
  cursorRecordId: string
  project: string
  dryRun: boolean
  database?: Database
}) {
  assertWorkerDocStoreWriteAllowed('removeCursorContextForLifecycle')
  const owner = { kind: 'project' as const, name: input.project }
  return removeHolderItemsExceptRulings({
    holder: cursorContextHolder(input.cursorRecordId),
    listOwner: owner,
    writeOwner: owner,
    dryRun: input.dryRun,
    database: input.database,
  })
}

async function removeHolderItemsExceptRulings(input: {
  holder: string
  listOwner: NonNullable<Parameters<typeof hostedContextItemClient>[1]>
  writeOwner: Parameters<typeof hostedContextItemClient>[1]
  dryRun: boolean
  database?: Database
}) {
  const { holder, database = db() } = input
  const items = (await listContextItems({ holder, owner: input.listOwner }, database)).filter(
    (item) => !survivesBulkRemoval(item),
  )
  if (input.dryRun) return { holder, removed: items.length, alreadyAbsent: 0 }
  writableDb()
  const result = await applyRecordWriteAuthority({
    local: () => ({
      removed: removeLocalContextHolder(holder, survivesBulkRemoval, database),
      alreadyAbsent: 0,
    }),
    hosted: async () => {
      const client = await hostedContextItemClient(holder, input.writeOwner)
      let removed = 0
      let alreadyAbsent = 0
      for (const item of items) {
        const hosted = await client.remove(item.recordId, { expectedRevision: item.revision })
        if (hosted.removed) removed++
        else alreadyAbsent++
      }
      return { removed, alreadyAbsent }
    },
  })
  return { holder, ...result }
}

/** Lists one scope of stored context through the context service read boundary. */
export async function scopeContextHolders(
  holderKind: ContextHolderKind,
  database: Database = db(),
) {
  return (await listContextHolders(holderKind, database)).map(
    ({ holder, holderId, updatedAt, items }) => ({
      holder,
      holderId,
      updatedAt,
      items,
    }),
  )
}

export async function sessionContextHolders(database: Database) {
  return (await scopeContextHolders('session', database)).map(
    ({ holder, holderId, updatedAt, items }) => ({
      holder,
      session: holderId,
      updatedAt,
      items,
    }),
  )
}

export type ResumeBriefState = 'open' | 'absent' | 'unreadable'

function localSessionHasOpenResumeBrief(database: Database, session: string): boolean {
  return listDocsStore({ scope: 'resume' }, database).some((doc) => {
    if (parseResumeFrontmatter(doc.body)?.status !== 'open') return false
    return latestStoredDocAuthorSession(doc.record_id, database) === session
  })
}

function sessionResumeProjects(database: Database, session: string): string[] {
  return database
    .query<{ project: string }, [string, string]>(
      `SELECT DISTINCT project FROM presence WHERE session_id=? AND project IS NOT NULL
       UNION
       SELECT DISTINCT project.name AS project
       FROM run JOIN project ON project.record_id=run.project_record_id
       WHERE run.session_id=?`,
    )
    .all(session, session)
    .map((row) => row.project.trim())
    .filter(Boolean)
}

async function hostedProjectHasOpenResumeBrief(project: string, session: string): Promise<boolean> {
  const client = await hostedDocClient('resume', project)
  let cursor: string | null = null
  do {
    const page = await client.listDocs({ scope: 'resume', subject: project, limit: 100, cursor })
    for (const row of page.items) {
      if (typeof row.body !== 'string' || parseResumeFrontmatter(row.body)?.status !== 'open')
        continue
      if (typeof row.id !== 'string') continue
      const revisions = (await client.listRevisions(row.id)) as Array<{
        op: string
        sessionId: string | null
        at: string
      }>
      const author = revisions
        .filter((revision) => revision.op !== 'consume')
        .sort((left, right) => right.at.localeCompare(left.at))[0]?.sessionId
      if (author === session) return true
    }
    cursor = page.nextCursor
  } while (cursor)
  return false
}

/** Reads resume-brief liveness from the same authority as the context-holder sweep. */
export async function sessionResumeBriefState(
  readSource: 'local' | 'hosted',
  database: Database,
  session: string,
): Promise<ResumeBriefState> {
  if (readSource === 'local')
    return localSessionHasOpenResumeBrief(database, session) ? 'open' : 'absent'
  const projects = sessionResumeProjects(database, session)
  if (projects.length === 0) return 'unreadable'
  try {
    for (const project of projects)
      if (await hostedProjectHasOpenResumeBrief(project, session)) return 'open'
    return 'absent'
  } catch {
    return 'unreadable'
  }
}

type SessionDropOwner = Parameters<typeof hostedContextItemClient>[1]

/** The write owner of a session holder whose listed space is unknown, from the session's project. */
function recordedSessionOwner(session: string, holder: string): SessionDropOwner {
  const sessionOwner = db()
    .query<{ project: string | null }, [string]>('SELECT project FROM presence WHERE session_id=?')
    .get(session)
  const runOwner = sessionOwner?.project?.trim()
    ? null
    : db()
        .query<{ project: string | null }, [string]>(
          `SELECT project.name AS project
           FROM run JOIN project ON project.record_id=run.project_record_id
           WHERE run.session_id=? ORDER BY run.number DESC LIMIT 1`,
        )
        .get(session)
  const project = sessionOwner?.project?.trim() || runOwner?.project?.trim()
  if (!project)
    throw new Error(
      `session ${session} has no recorded owning project\n` +
        'remedy: restore the session registry row with its owning project, then retry the lifecycle operation',
    )
  return holder.startsWith('session:') ? { kind: 'session', checkoutProject: project } : undefined
}

/** Hosted lifecycle removal is unconditional like task clearing; the selected record revision guards against a changed item. */
async function dropSessionContextItemForLifecycle(input: {
  session: string
  holder?: string
  id: string
  localExpectedRevision: string
  reason: string
  /** The hosted space the item was listed from; without it the holder's own destination applies. */
  spaceId?: string
  recordId?: string
}) {
  assertWorkerDocStoreWriteAllowed('dropSessionContextItemForLifecycle')
  const holder = input.holder ?? `session:${input.session}`
  writableDb()
  const listedIn: SessionDropOwner = input.spaceId
    ? { kind: 'space', value: input.spaceId }
    : undefined
  const item = await getContextItem(holder, input.id, db(), listedIn)
  if (!item) return { holder, id: input.id, outcome: 'already-absent' as const }
  if (input.recordId && item.recordId !== input.recordId)
    return { holder, id: input.id, outcome: 'already-absent' as const }
  if (survivesBulkRemoval(item)) return { holder, id: input.id, outcome: 'kept' as const }
  const result = await applyRecordWriteAuthority({
    local: () =>
      removeLocalContextItem(holder, input.id, input.localExpectedRevision)
        ? ('dropped' as const)
        : ('already-absent' as const),
    hosted: async () => {
      if (item.revision !== input.localExpectedRevision)
        throw new Error(
          `context item ${holder}/${input.id} changed since it was selected\n` +
            'remedy: retry the lifecycle operation',
        )
      const client = await hostedContextItemClient(
        holder,
        listedIn ?? recordedSessionOwner(input.session, holder),
      )
      const hosted = await client.remove(item.recordId, { expectedRevision: item.revision })
      return hosted.removed ? ('dropped' as const) : ('already-absent' as const)
    },
  })
  return { holder, id: input.id, outcome: result }
}

/** Clear context selected by the established stale-context policy before an external brief. */
export async function dropContextItemsForSessionBrief(input: {
  session: string
  items: Array<{ holder: string; id: string; revision: string; recordId?: string }>
  spaceId?: string
}) {
  const results: Array<{
    holder: string
    id: string
    outcome: 'dropped' | 'already-absent' | 'kept'
  }> = []
  for (const item of input.items) {
    if (input.spaceId && !item.recordId) continue
    const address = splitContextHolder(item.holder)
    const ownership = holderOwnershipRefusal(
      item.holder,
      input.session,
      item.id,
      address.holderKind === 'cursor'
        ? (await contextCursorOwner(item.holder))?.session_id
        : undefined,
    )
    if (ownership) throw new ContextWriteRefusalError(ownership)
    const result = await dropSessionContextItemForLifecycle({
      session: input.session,
      holder: item.holder,
      id: item.id,
      localExpectedRevision: item.revision,
      reason: 'clear stale context before external session brief',
      spaceId: input.spaceId,
      recordId: input.spaceId ? item.recordId : undefined,
    })
    results.push({ holder: result.holder, id: result.id, outcome: result.outcome })
  }
  return results
}

type SessionContextDropOutcome = 'dropped' | 'already-absent' | 'would-drop' | 'kept' | 'failed'

export type SessionContextDropResult = {
  item: Awaited<ReturnType<typeof sessionContextItems>>[number]
  outcome: SessionContextDropOutcome
  error: string | null
}

/** The single lifecycle loop for dropping selected items from one session holder. */
export async function dropSessionContextItemsForLifecycle(input: {
  session: string
  items: CataloguedContextItem[]
  reason: string
  dryRun?: boolean
}): Promise<SessionContextDropResult[]> {
  const results: SessionContextDropResult[] = []
  for (const item of input.items) {
    if (survivesBulkRemoval(item)) {
      results.push({ item, outcome: 'kept', error: null })
      continue
    }
    if (item.revision === null) {
      results.push({
        item,
        outcome: 'failed',
        error: 'context item revision is unavailable',
      })
      continue
    }
    if (input.dryRun) {
      results.push({ item, outcome: 'would-drop', error: null })
      continue
    }
    try {
      const result = await dropSessionContextItemForLifecycle({
        session: input.session,
        id: item.id,
        localExpectedRevision: item.revision,
        reason: input.reason,
        spaceId: item.spaceId,
      })
      results.push({
        item,
        outcome: result.outcome,
        error: null,
      })
    } catch (error) {
      results.push({
        item,
        outcome: 'failed',
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return results
}

export async function setContextItem(
  input: ContextHolderSelection & {
    id: string
    kind: ContextItemKind
    source: string
    body: string
    expectedRevision?: string
  },
) {
  assertWorkerDocStoreWriteAllowed('setContextItem')
  const { holder, task, children } = await resolveContextHolder(input)
  writableDb()
  const questionNumber = /^(?:q)(\d+)$/.exec(input.source.trim())
  const item = {
    holder,
    id: input.id,
    kind: input.kind,
    source: input.source,
    body: input.body,
    questionNumber:
      ['ruling', 'position'].includes(input.kind) && questionNumber
        ? Number(questionNumber[1])
        : null,
    target: null as string | null,
  }
  // Ownership is refused before pointer resolution reads git or a task tracker for the caller.
  const cursorOwner = await contextCursorOwner(holder, db(), input.cursorProject)
  const ownership = holderOwnershipRefusal(holder, sessionId(), input.id, cursorOwner?.session_id)
  if (ownership) throw new ContextWriteRefusalError(ownership)
  if (input.kind === 'pointer') item.target = await resolvedPointerTarget(input.body)
  await assertContextSetAllowed(
    task
      ? { holder, item, contextTask: task, contextTaskChildren: children }
      : { holder, item, cursorOwner },
    listContextItems,
  )
  const localInput = {
    holder,
    slug: input.id,
    kind: input.kind,
    body: input.body,
    source: input.source,
    questionNumber: item.questionNumber,
    target: item.target,
    expectedRevision: input.expectedRevision,
  }
  const owner = cursorOwner
    ? { kind: 'project' as const, name: cursorOwner.project }
    : contextTaskOwner(task ?? undefined)
  const written = await applyRecordWriteAuthority({
    local: () => setLocalContextItem(localInput),
    hosted: async () => {
      const current = await getContextItem(holder, input.id, db(), owner)
      const client = await hostedContextItemClient(holder, owner)
      const address = splitContextHolder(holder)
      const result = await client.upsert({
        id: current?.recordId,
        holderKind: address.holderKind,
        holderId: address.holderId,
        slug: input.id,
        kind: input.kind,
        body: input.body,
        source: input.source,
        questionNumber: item.questionNumber,
        target: item.target,
        expectedRevision: input.expectedRevision,
      })
      return {
        ...item,
        recordId: result.id,
        revision: result.updatedAt,
        createdAt: result.createdAt,
        updatedAt: result.updatedAt,
      }
    },
  })
  const warning = task ? await taskCursorWarning(task) : null
  return {
    task: task?.key ?? null,
    holder: written.holder,
    id: written.id,
    kind: written.kind,
    source: written.source,
    body: written.body,
    revision: written.revision,
    warning,
  }
}

export async function dropContextItem(
  input: ContextHolderSelection & {
    id: string
    expectedRevision?: string
  },
) {
  assertWorkerDocStoreWriteAllowed('dropContextItem')
  const { holder, task } = await resolveContextHolder(input)
  writableDb()
  const item = await getContextItem(holder, input.id)
  if (!item)
    return {
      holder,
      task: task?.key ?? null,
      id: input.id,
      removed: false,
      alreadyAbsent: true,
    }
  await assertContextDropAllowed({ item })
  const ruling = survivesBulkRemoval(item)
  if (ruling) assertRulingDeletionPassed(holder, input.id)
  const result = await applyRecordWriteAuthority({
    local: () => ({
      removed: removeLocalContextItem(holder, input.id, input.expectedRevision),
      alreadyAbsent: false,
    }),
    hosted: async () => {
      const client = await hostedContextItemClient(holder, contextTaskOwner(task ?? undefined))
      const result = await client.remove(item.recordId, {
        expectedRevision: input.expectedRevision,
      })
      return {
        removed: result.removed,
        alreadyAbsent: !result.removed,
      }
    },
  })
  return {
    holder,
    task: task?.key ?? null,
    id: input.id,
    ...result,
    ...(ruling && result.removed ? { body: item.body } : {}),
  }
}

/** A ruling deletion needs a reason, which the override record keeps. */
function assertRulingDeletionPassed(holder: string, id: string): void {
  const subject = { kind: 'context-item', id: `${holder}/${id}` }
  if (passRefusal('context.ruling-drop', subject)) return
  throw new ContextWriteRefusalError(
    renderRefusal(
      refusal(
        'context.ruling-drop',
        `refusing to delete ruling ${subject.id}: a ruling is deleted only with a recorded reason`,
        overrideRemedy('context.ruling-drop', subject),
      ),
    ),
  )
}
