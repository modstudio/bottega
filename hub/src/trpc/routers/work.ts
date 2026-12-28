import { initTRPC, TRPCError } from '@trpc/server'
import { z } from 'zod'
import { TASK_TITLE_MAX } from '../../../../shared/task-shape.ts'
import { ARRAY_MCP_STATUS_WRITE_CONFIRM } from '../../../../shared/trackers.ts'
import { strip, view } from '../../orch-view.ts'
import {
  commentTask,
  deleteTaskComment,
  editTaskComment,
  StaleTaskBodyError,
  setTask,
  setTaskBody,
  taskRecord,
} from '../../task.ts'
import { TaskClosedWithResidueError } from '../../task-closed-residue.ts'
import { getTaskDocument, updateTaskDocument } from '../../task-document.ts'
import { listTaskDocumentVersions } from '../../task-document-versions.ts'
import { machineAttribution } from '../../task-machine-attribution.ts'
import { readTaskRelations } from '../../task-relations.ts'
import { setTaskThroughTracker } from '../../tracker-task-write.ts'
import type { Context } from '../context.ts'

const t = initTRPC.context<Context>().create()

function asWriteError(cause: unknown, conflict?: { from: string; to: string }): TRPCError {
  const message = cause instanceof Error ? cause.message : String(cause)
  if (message.startsWith('no task ')) {
    return new TRPCError({ code: 'NOT_FOUND', message, cause })
  }
  if (conflict) {
    return new TRPCError({
      code: 'CONFLICT',
      cause,
      message: `This document changed since you opened it (version ${conflict.from} → ${conflict.to}). Reload to see the current version; your edit was not saved.`,
    })
  }
  return new TRPCError({ code: 'BAD_REQUEST', message, cause })
}

async function write<T>(operation: () => T | Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (cause) {
    throw asWriteError(cause)
  }
}

const input = z.object({
  hours: z.union([z.literal(24), z.literal(48), z.literal(168), z.literal(720)]),
  filters: z.object({
    agent: z.string().max(64),
    project: z.string().max(64),
    source: z.string().max(64),
  }),
})

const taskIdentityInput = {
  key: z.string().min(1).max(64),
  scope: z.object({
    project: z.string().min(1).max(64).optional(),
    recordId: z.string().min(1).max(128).optional(),
  }),
}

type ViewData = Awaited<ReturnType<typeof view>>
type TaskData = Extract<ViewData, { dropped: unknown }>
type BoardData = Extract<ViewData, { cards: unknown }>

type WorkDeps = {
  strip: typeof strip
  view: typeof view
  taskRecord: typeof taskRecord
  setTaskThroughTracker: typeof setTaskThroughTracker
  setTask: typeof setTask
  setTaskBody: typeof setTaskBody
  commentTask: typeof commentTask
  editTaskComment: typeof editTaskComment
  deleteTaskComment: typeof deleteTaskComment
  machineAttribution: typeof machineAttribution
  getTaskDocument: typeof getTaskDocument
  updateTaskDocument: typeof updateTaskDocument
  listTaskDocumentVersions: typeof listTaskDocumentVersions
}

function setBodyProcedure(deps: WorkDeps) {
  return t.procedure
    .input(
      z.object({
        ...taskIdentityInput,
        body: z.string(),
        expectedVersion: z.string().min(1),
      }),
    )
    .mutation(async ({ input: value }) => {
      try {
        return await deps.setTaskBody(value.key, value.scope, value.body, value.expectedVersion)
      } catch (cause) {
        if (cause instanceof StaleTaskBodyError) {
          throw new TRPCError({ code: 'CONFLICT', message: cause.message, cause })
        }
        throw asWriteError(cause)
      }
    })
}

function setStatusProcedure(deps: WorkDeps) {
  return t.procedure
    .input(z.object({ ...taskIdentityInput, status: z.string().trim().min(1) }))
    .mutation(async ({ input: value }) => {
      const attribution = await deps.machineAttribution()
      try {
        const task = await deps.setTaskThroughTracker(
          value.key,
          value.scope,
          { status: value.status },
          attribution,
          {
            confirm: ARRAY_MCP_STATUS_WRITE_CONFIRM,
          },
          { callingSession: null },
        )
        return { task, residueMessage: null }
      } catch (cause) {
        if (cause instanceof TaskClosedWithResidueError) {
          return { task: cause.task, residueMessage: cause.message }
        }
        throw asWriteError(cause)
      }
    })
}

function commentProcedures(deps: WorkDeps) {
  return {
    comment: t.procedure
      .input(z.object({ ...taskIdentityInput, body: z.string().trim().min(1) }))
      .mutation(async ({ input: value }) => {
        const attribution = await deps.machineAttribution()
        return write(() => deps.commentTask(value.key, value.scope, value.body, attribution))
      }),
    editComment: t.procedure
      .input(
        z.object({
          ...taskIdentityInput,
          commentId: z.string().uuid(),
          body: z.string().trim().min(1),
          expectedRevision: z.number().int().positive().optional(),
        }),
      )
      .mutation(async ({ input: value }) => {
        const attribution = await deps.machineAttribution()
        return write(() =>
          deps.editTaskComment(value.key, value.scope, value.commentId, value.body, attribution, {
            ...(value.expectedRevision === undefined
              ? {}
              : { expectedRevision: value.expectedRevision }),
          }),
        )
      }),
    deleteComment: t.procedure
      .input(
        z.object({
          ...taskIdentityInput,
          commentId: z.string().uuid(),
          expectedRevision: z.number().int().positive().optional(),
        }),
      )
      .mutation(async ({ input: value }) => {
        const attribution = await deps.machineAttribution()
        return write(() =>
          deps.deleteTaskComment(value.key, value.scope, value.commentId, attribution, {
            ...(value.expectedRevision === undefined
              ? {}
              : { expectedRevision: value.expectedRevision }),
          }),
        )
      }),
  }
}

function documentVersionsProcedure(deps: WorkDeps) {
  return (
    t.procedure
      // The label resolves for a hosted document this machine has not pulled; a UUID would not.
      .input(
        z.object({
          label: z.string().min(1).max(80),
          project: z.string().min(1).max(64).optional(),
          cursor: z.string().min(1).max(100).nullish(),
        }),
      )
      .query(({ input: value }) =>
        write(async () => {
          const { versions, nextCursor } = await deps.listTaskDocumentVersions(
            value.label,
            value.cursor ? { cursor: value.cursor } : {},
            { scope: { project: value.project } },
          )
          return { versions, nextCursor }
        }),
      )
  )
}

export function createWorkRouter(given: Partial<WorkDeps> = {}) {
  const deps: WorkDeps = {
    strip,
    view,
    taskRecord,
    setTaskThroughTracker,
    setTask,
    setTaskBody,
    commentTask,
    editTaskComment,
    deleteTaskComment,
    machineAttribution,
    getTaskDocument,
    updateTaskDocument,
    listTaskDocumentVersions,
    ...given,
  }
  const taskView = (name: 'flight' | 'done') =>
    t.procedure.input(input).query(async ({ input: value }) => ({
      ...deps.strip(value.hours),
      view: name,
      data: (await deps.view(name, value.hours, value.filters)) as TaskData,
    }))
  return t.router({
    taskRelations: t.procedure
      .input(z.object({ key: z.string(), recordId: z.string() }))
      .query(({ input: value }) => readTaskRelations(value.key, value.recordId)),
    task: t.procedure.input(z.object(taskIdentityInput)).query(async ({ input: value }) => {
      let readerUserId: string | null = null
      try {
        readerUserId = (await deps.machineAttribution()).actorUserId
      } catch {
        // An unavailable record identity makes hosted comments non-editable, not unreadable.
      }
      try {
        return await deps.taskRecord(value.key, value.scope, readerUserId)
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause)
        if (message.startsWith('no task ')) throw new TRPCError({ code: 'NOT_FOUND', message })
        throw cause
      }
    }),
    setStatus: setStatusProcedure(deps),
    setTitle: t.procedure
      .input(
        z.object({
          ...taskIdentityInput,
          title: z.string().trim().min(1).max(TASK_TITLE_MAX),
          expectedRevision: z.number().int().positive().optional(),
        }),
      )
      .mutation(async ({ input: value }) => {
        const attribution = await deps.machineAttribution()
        return write(() =>
          deps.setTask(value.key, value.scope, { title: value.title }, attribution, {
            ...(value.expectedRevision === undefined
              ? {}
              : { expectedRevision: value.expectedRevision }),
          }),
        )
      }),
    setBody: setBodyProcedure(deps),
    ...commentProcedures(deps),
    documentVersions: documentVersionsProcedure(deps),
    setDocument: t.procedure
      .input(
        z.object({
          id: z.uuid(),
          title: z.string().trim().min(1).max(500),
          body: z.string(),
          version: z.string().min(1),
        }),
      )
      .mutation(async ({ input: value }) => {
        try {
          return await deps.updateTaskDocument(value.id, {
            title: value.title,
            body: value.body,
            expectedVersion: value.version,
          })
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause)
          if (message.includes(`changed since version ${value.version}`)) {
            let current: Awaited<ReturnType<typeof deps.getTaskDocument>>
            try {
              current = await deps.getTaskDocument(value.id)
            } catch (lookupCause) {
              throw asWriteError(lookupCause)
            }
            throw asWriteError(cause, { from: value.version, to: current.version })
          }
          throw asWriteError(cause)
        }
      }),
    flight: taskView('flight'),
    board: t.procedure.input(input).query(async ({ input: value }) => ({
      ...deps.strip(value.hours),
      view: 'board' as const,
      data: (await deps.view('board', value.hours, value.filters)) as BoardData,
    })),
    done: taskView('done'),
  })
}

export const workRouter = createWorkRouter()
