// concern: hosted task-flow write contract
/** Declares the validated wire shapes for hosted task-flow command intents. */

import { v5 } from 'uuid'
import { z } from 'zod'
import { TASK_FLOW_STAGE_STATES } from './record-task-flow-contract.ts'

const TASK_FLOW_REQUEST_ID_NAMESPACE = v5.URL

/** Render stable trail entries only after the successor's display number is allocated. */
export function workflowHandoffTrail(input: {
  closed: unknown[]
  current: { n: number; slug: string }
  remaining: Array<{ n: number; slug: string }>
  targetWorkflow: string
  successorNumber: number
  reason: string
  at: string
}): unknown[] {
  return [
    ...input.closed,
    {
      ...input.current,
      note: `handed off to ${input.targetWorkflow} (cursor ${input.successorNumber}): ${input.reason}`,
      at: input.at,
    },
    ...input.remaining.map((step) => ({ ...step, note: 'not run: handed off', at: input.at })),
  ]
}

export function taskFlowRequestId(intent: TaskFlowIntent, parts: readonly string[]): string {
  return v5(JSON.stringify([intent, ...parts]), TASK_FLOW_REQUEST_ID_NAMESPACE)
}

const id = z.string().uuid()
const stamp = z.string().datetime()
const revision = z.number().int().positive()
const nullableId = id.nullable()
const nullableText = z.string().nullable()
const stepPlan = z.record(z.string(), z.enum(['on', 'off']))

const flowInsert = z.object({
  id,
  projectId: id,
  taskId: nullableId,
  parentFlowRecordId: nullableId.default(null),
  state: z.enum(['open', 'done', 'dropped']),
  openStageRecordId: nullableId,
  openingMachineId: id,
  updatedMachineId: id,
  createdAt: stamp,
  updatedAt: stamp,
})

const importedFlow = flowInsert.extend({ revision })

const stageInsert = z.object({
  id,
  flowRecordId: id,
  projectId: id,
  workflow: z.string(),
  mode: z.string(),
  workflowKey: z.string(),
  instanceId: z.string(),
  sessionId: nullableText,
  workflowVersionId: id,
  catalogueVersionId: id,
  arguments: z.record(z.string(), z.string()),
  activeOrdinal: z.number().int().nonnegative(),
  activeSlug: z.string(),
  state: z.enum(TASK_FLOW_STAGE_STATES),
  closedStepNotes: z.array(z.unknown()),
  question: nullableText,
  autonomy: nullableText,
  enforcement: z.string(),
  totalSteps: z.number().int().positive(),
  openedMachineId: id,
  takenOverFromMachineId: nullableId,
  lastAdvancedMachineId: id,
  createdAt: stamp,
  updatedAt: stamp,
  handedOffFromRecordId: nullableId.optional(),
  stepPlan: stepPlan.nullable().optional(),
})

const importedStage = stageInsert.extend({ revision })

const revisionReference = z.object({ id, expectedRevision: revision })
const mutation = <T extends z.ZodRawShape>(values: z.ZodObject<T>) =>
  revisionReference.extend({ values })

const flowComposeValues = z.object({
  state: z.enum(['open', 'done', 'dropped']).optional(),
  openStageRecordId: nullableId.optional(),
  openingMachineId: id.optional(),
  updatedMachineId: id,
  updatedAt: stamp,
  parentFlowRecordId: nullableId.optional(),
})
const stageComposeValues = z.object({
  flowRecordId: id.optional(),
  instanceId: z.string().optional(),
  sessionId: nullableText.optional(),
  openedMachineId: id.optional(),
  takenOverFromMachineId: nullableId.optional(),
  lastAdvancedMachineId: id.optional(),
  updatedAt: stamp,
})
const stageUpdateValues = z.object({
  workflowKey: z.string().optional(),
  instanceId: z.string().optional(),
  sessionId: nullableText.optional(),
  arguments: z.record(z.string(), z.string()).optional(),
  activeOrdinal: z.number().int().nonnegative().optional(),
  activeSlug: z.string().optional(),
  state: z.enum(TASK_FLOW_STAGE_STATES).optional(),
  closedStepNotes: z.array(z.unknown()).optional(),
  question: nullableText.optional(),
  autonomy: nullableText.optional(),
  enforcement: z.string().optional(),
  takenOverFromMachineId: nullableId.optional(),
  lastAdvancedMachineId: id.optional(),
  updatedAt: stamp,
})
const flowCloseValues = z.object({
  state: z.enum(['open', 'done', 'dropped']).optional(),
  openStageRecordId: nullableId,
  updatedMachineId: id,
  updatedAt: stamp,
})

const obligationInsert = z.object({
  id,
  stageRecordId: id,
  stepOrdinal: z.number().int(),
  stepSlug: z.string(),
  floor: z.string(),
  requirePullRequest: z.boolean(),
  expectedExitCode: z.number().int(),
  expectedStatus: z.string(),
  floorDeferrable: z.boolean(),
  reason: z.string(),
  sessionId: nullableText,
  createdAt: stamp,
  satisfiedAt: stamp.nullable(),
  satisfiedStepOrdinal: z.number().int().nullable(),
  satisfiedStepSlug: nullableText,
  satisfiedEvidence: z.array(z.unknown()).nullable(),
  abandonedAt: stamp.nullable(),
  abandonedReason: nullableText,
  operatorRuling: z.boolean(),
})
const obligationUpdate = z.object({
  id,
  stageRecordId: id,
  satisfiedAt: stamp.nullable().optional(),
  satisfiedStepOrdinal: z.number().int().nullable().optional(),
  satisfiedStepSlug: nullableText.optional(),
  satisfiedEvidence: z.array(z.unknown()).nullable().optional(),
  abandonedAt: stamp.nullable().optional(),
  abandonedReason: nullableText.optional(),
})
const textInsert = z.object({
  id,
  stageRecordId: id,
  stepOrdinal: z.number().int(),
  stepSlug: z.string(),
  body: z.string(),
  createdAt: stamp,
})
const copyInsert = z.object({
  id,
  workflowTextRecordId: id,
  stageRecordId: id,
  taskDocumentReference: z.string(),
  copiedAt: stamp,
})

const base = { requestId: id }
const taskFlowComposeSchema = z
  .object({
    ...base,
    flowInsert: flowInsert.optional(),
    flowChange: mutation(flowComposeValues).optional(),
    stageInsert: stageInsert.optional(),
    stageChanges: z.array(mutation(stageComposeValues)).default([]),
  })
  .refine(({ flowInsert, flowChange, stageInsert, stageChanges }) =>
    Boolean(flowInsert || flowChange || stageInsert || stageChanges.length),
  )
const taskFlowStageUpdateSchema = z.object({
  ...base,
  stages: z.array(mutation(stageUpdateValues)).min(1),
  flow: mutation(flowComposeValues).optional(),
})
const taskFlowRepinSchema = z.object({
  ...base,
  expected: z.object({
    sessionId: nullableText,
    state: z.enum(TASK_FLOW_STAGE_STATES),
    activeOrdinal: z.number().int().nonnegative(),
    workflowVersionId: id,
    catalogueVersionId: id,
    noPendingAwait: z.literal(true),
    noOpenWorkflowQuestion: z.literal(true),
  }),
  stage: mutation(
    z.object({
      workflowVersionId: id,
      catalogueVersionId: id,
      totalSteps: z.number().int().positive(),
      stepPlan: stepPlan.optional(),
      closedStepNotes: z.array(z.unknown()),
      updatedAt: stamp,
    }),
  ),
})
const taskFlowAdvanceSchema = z.object({
  ...base,
  stage: mutation(stageUpdateValues),
  flow: mutation(flowCloseValues).optional(),
  obligationInserts: z.array(obligationInsert).default([]),
  obligationUpdates: z.array(obligationUpdate).default([]),
  deleteTextIds: z.array(id).default([]),
})
const taskFlowAwaitRulingSchema = z.object({
  ...base,
  stage: mutation(
    stageUpdateValues
      .pick({
        arguments: true,
        closedStepNotes: true,
        state: true,
        question: true,
        sessionId: true,
        updatedAt: true,
      })
      .extend({ state: z.literal('awaiting-ruling'), question: z.string() }),
  ),
})
const taskFlowAbandonSchema = z.object({
  ...base,
  stage: mutation(
    stageUpdateValues
      .pick({
        state: true,
        closedStepNotes: true,
        question: true,
        sessionId: true,
        updatedAt: true,
      })
      .extend({ state: z.literal('abandoned') }),
  ),
  flow: mutation(flowCloseValues).optional(),
  obligationUpdates: z.array(obligationUpdate).default([]),
  deleteTextIds: z.array(id).default([]),
})
const taskFlowHandoffSchema = z.object({
  ...base,
  flow: mutation(
    flowComposeValues.pick({ openStageRecordId: true, updatedMachineId: true, updatedAt: true }),
  ),
  oldStage: revisionReference,
  newStage: stageInsert.extend({ handedOffFromRecordId: id }),
  trail: z.object({
    closed: z.array(z.unknown()),
    current: z.object({ n: z.number().int().positive(), slug: z.string() }),
    remaining: z.array(z.object({ n: z.number().int().positive(), slug: z.string() })),
    targetWorkflow: z.string(),
    reason: z.string(),
    at: stamp,
  }),
})
const taskFlowAdoptSchema = z.object({
  ...base,
  stage: revisionReference,
  stageValues: stageUpdateValues.pick({ workflowKey: true, arguments: true }).optional(),
  taskId: id,
  state: z.enum(['open', 'done', 'dropped']).optional(),
  updatedMachineId: id,
  updatedAt: stamp,
})
const taskFlowAttachTextSchema = z.object({ ...base, rows: z.array(textInsert).min(1) })
const taskFlowDeleteTextSchema = z.object({
  ...base,
  stageRecordId: id,
  ids: z.array(id).min(1),
})
const taskFlowCopyTextSchema = z.object({ ...base, row: copyInsert })
const taskFlowImportSchema = z.object({
  ...base,
  flow: importedFlow,
  stages: z.array(importedStage),
  obligations: z.array(obligationInsert).default([]),
  texts: z.array(textInsert).default([]),
  copies: z.array(copyInsert).default([]),
})

export const taskFlowIntentSchemas = {
  import: taskFlowImportSchema,
  compose: taskFlowComposeSchema,
  'stage-update': taskFlowStageUpdateSchema,
  repin: taskFlowRepinSchema,
  advance: taskFlowAdvanceSchema,
  'await-ruling': taskFlowAwaitRulingSchema,
  abandon: taskFlowAbandonSchema,
  handoff: taskFlowHandoffSchema,
  adopt: taskFlowAdoptSchema,
  'attach-text': taskFlowAttachTextSchema,
  'delete-text': taskFlowDeleteTextSchema,
  'copy-text': taskFlowCopyTextSchema,
} as const

export type TaskFlowIntent = keyof typeof taskFlowIntentSchemas
/** Both appliers refuse an open stage adopted into a flow whose open slot another stage holds. */
export const TASK_FLOW_ADOPT_OPEN_SLOT_REFUSAL =
  'the task flow already has another open stage; close or abandon it before adopting this stage'
export type TaskFlowLiveIntent = Exclude<TaskFlowIntent, 'import'>
export type TaskFlowIntentInput<K extends TaskFlowIntent> = z.input<
  (typeof taskFlowIntentSchemas)[K]
>
export type TaskFlowIntentBody<K extends TaskFlowIntent> = z.output<
  (typeof taskFlowIntentSchemas)[K]
>
export const taskFlowWriteResultSchema = z.object({ revisions: z.record(id, revision) })
export type TaskFlowWriteResult = z.infer<typeof taskFlowWriteResultSchema>
export const taskFlowComposeResultSchema = taskFlowWriteResultSchema.extend({
  stage: z.object({ id, number: z.number().int().positive() }).nullable(),
})
export const taskFlowImportResultSchema = taskFlowWriteResultSchema.extend({
  stages: z.array(z.object({ id, number: z.number().int().positive() })),
})
export type TaskFlowImportResult = z.infer<typeof taskFlowImportResultSchema>
export const taskFlowHandoffResultSchema = taskFlowWriteResultSchema.extend({
  stage: z.object({ id, number: z.number().int().positive() }),
})
export type TaskFlowComposeResult = z.infer<typeof taskFlowComposeResultSchema>
export const taskFlowAdoptResultSchema = taskFlowWriteResultSchema.extend({ flowRecordId: id })
export type TaskFlowAdoptResult = z.infer<typeof taskFlowAdoptResultSchema>
export type TaskFlowIntentResult<K extends TaskFlowIntent> = K extends 'compose'
  ? TaskFlowComposeResult
  : K extends 'import'
    ? TaskFlowImportResult
    : K extends 'adopt'
      ? TaskFlowAdoptResult
      : K extends 'handoff'
        ? z.infer<typeof taskFlowHandoffResultSchema>
        : TaskFlowWriteResult
