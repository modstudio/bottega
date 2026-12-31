// concern: hosted task-flow read contract
/** Validates the tenant-bound flow and open-stage read used by keyed workflow selection. */
import { z } from 'zod'
import { decodeTaskFlowStageListCursor, type TaskFlowStageListCursor } from './record-cursor.ts'

export const RECORD_TASK_FLOW_NOT_FOUND_MESSAGE = 'hosted task flow was not found'
export const RECORD_TASK_FLOW_NOT_FOUND_CODE = 'task_flow_not_found'
export const TASK_FLOW_STAGE_LIST_LIMIT_MAX = 1_000
export const TASK_FLOW_STAGE_LIST_WORKFLOW_KEYS_MAX = 100
export const TASK_FLOW_PRESENCE_BATCH_MAX = 500
export const TASK_FLOW_STAGE_SUMMARY_BATCH_MAX = 200
export const TASK_FLOW_STAGE_LIST_REMEDY = `Pass projectId, projectId with number, sessionId, states, taskKey, workflow, mode, workflowKey, workflowKeys, keyless, primaryInstance, taskId, unlinked, linked, or openedMachineId; workflowKeys accepts at most ${TASK_FLOW_STAGE_LIST_WORKFLOW_KEYS_MAX} values and limit must be from 1 through ${TASK_FLOW_STAGE_LIST_LIMIT_MAX}. Restart the list without cursor when its cursor is invalid.`

const nullableId = z.string().uuid().nullable()
const machine = z.object({ id: z.string().uuid(), displayName: z.string().min(1) })
export const TASK_FLOW_STAGE_STATES = ['running', 'awaiting-ruling', 'done', 'abandoned'] as const
export type TaskFlowStageState = (typeof TASK_FLOW_STAGE_STATES)[number]
export const TASK_FLOW_OPEN_STAGE_STATES = [
  'running',
  'awaiting-ruling',
] as const satisfies readonly TaskFlowStageState[]
export const TASK_FLOW_CLOSED_STAGE_STATES = [
  'done',
  'abandoned',
] as const satisfies readonly TaskFlowStageState[]
export function taskFlowStageStateSqlList(states: readonly TaskFlowStageState[]): string {
  return states.map((state) => `'${state}'`).join(',')
}
export const TASK_FLOW_OPEN_STAGE_STATES_SQL = taskFlowStageStateSqlList(
  TASK_FLOW_OPEN_STAGE_STATES,
)
export const TASK_FLOW_CLOSED_STAGE_STATES_SQL = taskFlowStageStateSqlList(
  TASK_FLOW_CLOSED_STAGE_STATES,
)
export function isOpenStageState(
  state: string,
): state is (typeof TASK_FLOW_OPEN_STAGE_STATES)[number] {
  return (TASK_FLOW_OPEN_STAGE_STATES as readonly string[]).includes(state)
}
export function isClosedStageState(
  state: string,
): state is (typeof TASK_FLOW_CLOSED_STAGE_STATES)[number] {
  return (TASK_FLOW_CLOSED_STAGE_STATES as readonly string[]).includes(state)
}
type ClassifiedTaskFlowStageState =
  | (typeof TASK_FLOW_OPEN_STAGE_STATES)[number]
  | (typeof TASK_FLOW_CLOSED_STAGE_STATES)[number]
type TaskFlowStageStatePartition =
  Exclude<TaskFlowStageState, ClassifiedTaskFlowStageState> extends never
    ? Extract<
        (typeof TASK_FLOW_OPEN_STAGE_STATES)[number],
        (typeof TASK_FLOW_CLOSED_STAGE_STATES)[number]
      > extends never
      ? unknown
      : never
    : never
const taskFlowStageStatePartition: TaskFlowStageStatePartition = true
void taskFlowStageStatePartition
const stageState = z.enum(TASK_FLOW_STAGE_STATES)

const hostedTaskFlowObligationSchema = z.object({
  id: z.string().uuid(),
  stageRecordId: z.string().uuid(),
  stepOrdinal: z.number().int(),
  stepSlug: z.string(),
  floor: z.string(),
  requirePullRequest: z.boolean(),
  expectedExitCode: z.number().int(),
  expectedStatus: z.string(),
  floorDeferrable: z.boolean(),
  reason: z.string(),
  sessionId: z.string().nullable(),
  createdAt: z.string(),
  satisfiedAt: z.string().nullable(),
  satisfiedStepOrdinal: z.number().int().nullable(),
  satisfiedStepSlug: z.string().nullable(),
  satisfiedEvidence: z.array(z.unknown()).nullable(),
  abandonedAt: z.string().nullable(),
  abandonedReason: z.string().nullable(),
  operatorRuling: z.boolean(),
})
const hostedTaskFlowStepTextSchema = z.object({
  id: z.string().uuid(),
  stageRecordId: z.string().uuid(),
  stepOrdinal: z.number().int(),
  stepSlug: z.string(),
  body: z.string(),
  createdAt: z.string(),
})
const hostedTaskFlowTextCopySchema = z.object({
  id: z.string().uuid(),
  workflowTextRecordId: z.string().uuid(),
  stageRecordId: z.string().uuid(),
  taskDocumentReference: z.string(),
  copiedAt: z.string(),
})

const hostedTaskFlowStageSummarySchema = z.object({
  id: z.string().uuid(),
  flowRecordId: z.string().uuid(),
  projectId: z.string().uuid(),
  projectName: z.string().nullable(),
  number: z.number().int().positive(),
  workflow: z.string(),
  mode: z.string(),
  workflowKey: z.string().nullable().optional(),
  instanceId: z.string().nullable().optional(),
  sessionId: z.string().nullable().optional(),
  workflowVersionId: z.string().uuid(),
  workflowVersionNumber: z.number().int().positive().nullable(),
  catalogueVersionId: z.string().uuid(),
  catalogueVersionNumber: z.number().int().positive().nullable(),
  arguments: z.record(z.string(), z.string()),
  activeOrdinal: z.number().int().nonnegative(),
  activeSlug: z.string(),
  state: stageState,
  closedStepNotes: z.array(z.unknown()),
  question: z.string().nullable().optional(),
  autonomy: z.string().nullable().optional(),
  enforcement: z.string().nullable().optional(),
  totalSteps: z.number().int().positive(),
  openedMachineId: z.string().uuid(),
  takenOverFromMachineId: nullableId,
  lastAdvancedMachineId: z.string().uuid(),
  handedOffFromRecordId: nullableId.optional(),
  stepPlan: z
    .record(z.string(), z.enum(['on', 'off']))
    .nullable()
    .optional(),
  revision: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type HostedTaskFlowStageSummary = z.infer<typeof hostedTaskFlowStageSummarySchema>

const hostedTaskFlowStageListItemSchema = hostedTaskFlowStageSummarySchema.extend({
  closedStepNotes: z.array(z.unknown()).optional(),
})

const hostedTaskFlowStageBatchSummarySchema = hostedTaskFlowStageSummarySchema.extend({
  obligations: z.array(hostedTaskFlowObligationSchema),
})

const hostedTaskFlowStageSchema = hostedTaskFlowStageSummarySchema.extend({
  obligations: z.array(hostedTaskFlowObligationSchema).optional(),
  stepTexts: z.array(hostedTaskFlowStepTextSchema).optional(),
  textCopies: z.array(hostedTaskFlowTextCopySchema).optional(),
})

const hostedTaskFlowSummarySchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  taskId: z.string().uuid().nullable(),
  parentFlowRecordId: nullableId.optional(),
  taskKey: z.string().nullable(),
  state: z.enum(['open', 'done', 'dropped']),
  openStageRecordId: nullableId,
  openStageCount: z.number().int().nonnegative(),
  openingMachineId: z.string().uuid(),
  updatedMachineId: z.string().uuid(),
  revision: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const hostedTaskFlowSchema = z.object({
  space_id: z.string().uuid().optional(),
  flow: hostedTaskFlowSummarySchema,
  stage: hostedTaskFlowStageSchema.extend({ holder: machine }).nullable(),
  /** Every stage of the flow except the open stage. */
  otherStages: z.array(hostedTaskFlowStageSchema).optional(),
})

export type HostedTaskFlow = z.infer<typeof hostedTaskFlowSchema>
export const hostedTaskFlowStageByIdSchema = z.object({
  space_id: z.string().uuid().optional(),
  stage: hostedTaskFlowStageSchema,
  flow: hostedTaskFlowSummarySchema,
})
export type HostedTaskFlowStageById = z.infer<typeof hostedTaskFlowStageByIdSchema>

export const hostedTaskFlowTextByIdSchema = z.object({
  space_id: z.string().uuid().optional(),
  text: hostedTaskFlowStepTextSchema.nullable(),
  stage: z.object({ id: z.string().uuid(), number: z.number().int().positive() }),
  copy: hostedTaskFlowTextCopySchema.nullable(),
})
export type HostedTaskFlowTextById = z.infer<typeof hostedTaskFlowTextByIdSchema>

export const hostedTaskFlowObligationByIdSchema = z.object({
  space_id: z.string().uuid().optional(),
  obligation: hostedTaskFlowObligationSchema,
  stage: z.object({
    id: z.string().uuid(),
    number: z.number().int().positive(),
    state: stageState,
  }),
})
export type HostedTaskFlowObligationById = z.infer<typeof hostedTaskFlowObligationByIdSchema>

export const hostedTaskFlowStageListSchema = z
  .object({
    items: z.array(
      z.object({ stage: hostedTaskFlowStageListItemSchema, flow: hostedTaskFlowSummarySchema }),
    ),
    truncated: z.boolean(),
    nextCursor: z.string().nullable(),
  })
  .refine((value) => value.truncated === (value.nextCursor !== null), {
    message: 'nextCursor must be present exactly when the stage list is truncated',
  })
export type HostedTaskFlowStageList = z.infer<typeof hostedTaskFlowStageListSchema>

export const taskFlowStageSummariesInputSchema = z
  .object({ stageIds: z.array(z.string().uuid()).max(TASK_FLOW_STAGE_SUMMARY_BATCH_MAX) })
  .strict()
export type TaskFlowStageSummariesInput = z.output<typeof taskFlowStageSummariesInputSchema>
export const hostedTaskFlowStageSummariesSchema = z.object({
  items: z.array(
    z.object({ stage: hostedTaskFlowStageBatchSummarySchema, flow: hostedTaskFlowSummarySchema }),
  ),
})
export type HostedTaskFlowStageSummaries = z.infer<typeof hostedTaskFlowStageSummariesSchema>

export const hostedTaskFlowProjectReferenceCountsSchema = z.object({
  stages: z.number().int().nonnegative(),
  flows: z.number().int().nonnegative(),
})
export type HostedTaskFlowProjectReferenceCounts = z.infer<
  typeof hostedTaskFlowProjectReferenceCountsSchema
>

const taskFlowPresenceIds = z.array(z.string().uuid()).max(TASK_FLOW_PRESENCE_BATCH_MAX).default([])

export const taskFlowPresenceInputSchema = z
  .object({
    stageIds: taskFlowPresenceIds,
    flowIds: taskFlowPresenceIds,
    obligationIds: taskFlowPresenceIds,
    textIds: taskFlowPresenceIds,
    textCopyIds: taskFlowPresenceIds,
    questionIds: taskFlowPresenceIds,
    questionAuditIds: taskFlowPresenceIds,
  })
  .strict()
export type TaskFlowPresenceInput = z.input<typeof taskFlowPresenceInputSchema>
export type TaskFlowPresence = z.output<typeof taskFlowPresenceInputSchema>

export const questionAuditIdentitySchema = z
  .object({
    questionId: z.string().uuid(),
    action: z.string().min(1),
    at: z.string().min(1),
  })
  .strict()
export type QuestionAuditIdentity = z.output<typeof questionAuditIdentitySchema>

export const taskFlowPresenceResultSchema = taskFlowPresenceInputSchema.extend({
  questionAuditIdentities: z.array(questionAuditIdentitySchema).default([]),
})
export type TaskFlowPresenceResult = z.output<typeof taskFlowPresenceResultSchema>

export const TASK_FLOW_UUID_READ_SELECTORS = ['flowRecordId', 'taskId'] as const

const taskFlowUuidReadSelectorShape = Object.fromEntries(
  TASK_FLOW_UUID_READ_SELECTORS.map((selector) => [selector, z.string().uuid().optional()]),
) as Record<(typeof TASK_FLOW_UUID_READ_SELECTORS)[number], z.ZodOptional<z.ZodString>>

export const taskFlowReadQuerySchema = z
  .object({
    taskKey: z.string().min(1).optional(),
    ...taskFlowUuidReadSelectorShape,
  })
  .refine(
    (value) =>
      Number(Boolean(value.taskKey)) +
        TASK_FLOW_UUID_READ_SELECTORS.filter((selector) => value[selector]).length ===
      1,
  )
export type TaskFlowReadQueryInput = z.input<typeof taskFlowReadQuerySchema>

const trueFlag = z
  .enum(['true', 'false'])
  .optional()
  .transform((value) => (value === 'true' ? true : undefined))

const taskFlowStageListCursor = z
  .string()
  .min(1)
  .transform((value, context): TaskFlowStageListCursor => {
    try {
      return decodeTaskFlowStageListCursor(value)
    } catch {
      context.addIssue({ code: 'custom', message: 'invalid stage-list cursor' })
      return z.NEVER
    }
  })

export const taskFlowStageListQuerySchema = z
  .object({
    projectId: z.string().uuid().optional(),
    number: z.coerce.number().int().positive().optional(),
    sessionId: z.string().min(1).optional(),
    states: z.array(stageState).min(1).optional(),
    taskKey: z.string().min(1).optional(),
    workflow: z.string().min(1).optional(),
    mode: z.string().min(1).optional(),
    workflowKey: z.string().min(1).optional(),
    workflowKeys: z.array(z.string().min(1)).max(TASK_FLOW_STAGE_LIST_WORKFLOW_KEYS_MAX).optional(),
    keyless: trueFlag,
    primaryInstance: trueFlag,
    taskId: z.string().uuid().optional(),
    unlinked: trueFlag,
    linked: trueFlag,
    openedMachineId: z.string().uuid().optional(),
    view: z.enum(['summary']).optional(),
    order: z.enum(['project', 'newest']).default('project'),
    cursor: taskFlowStageListCursor.optional(),
    limit: z.coerce.number().int().min(1).max(TASK_FLOW_STAGE_LIST_LIMIT_MAX).default(200),
  })
  .superRefine((value, context) => {
    if (value.linked && value.unlinked)
      context.addIssue({
        code: 'custom',
        message: 'linked and unlinked cannot be combined; pass only one',
        path: ['linked'],
      })
    if (value.number !== undefined && value.projectId === undefined)
      context.addIssue({
        code: 'custom',
        message: 'stage number requires projectId',
        path: ['number'],
      })
    if (
      value.projectId === undefined &&
      value.number === undefined &&
      value.sessionId === undefined &&
      value.states === undefined &&
      value.taskKey === undefined &&
      value.workflow === undefined &&
      value.mode === undefined &&
      value.workflowKey === undefined &&
      value.workflowKeys === undefined &&
      value.keyless === undefined &&
      value.primaryInstance === undefined &&
      value.taskId === undefined &&
      value.unlinked === undefined &&
      value.linked === undefined &&
      value.openedMachineId === undefined
    )
      context.addIssue({ code: 'custom', message: 'at least one stage filter is required' })
    if (value.cursor !== undefined) {
      if (value.cursor.order !== value.order)
        context.addIssue({
          code: 'custom',
          message: 'cursor order does not match request order',
          path: ['cursor'],
        })
    }
  })
export type TaskFlowStageListQuery = z.infer<typeof taskFlowStageListQuerySchema>
export type TaskFlowStageListQueryInput = z.input<typeof taskFlowStageListQuerySchema>

/** The SQL form of `flowStepState`: a lifecycle attempt's status as a cursor state. */
export const FLOW_STEP_STATE_SQL = `CASE attempt.status WHEN 'waiting' THEN 'awaiting-ruling' WHEN 'running' THEN 'running'
      WHEN 'done' THEN 'done' ELSE 'abandoned' END`
