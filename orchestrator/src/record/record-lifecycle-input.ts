// concern: lifecycle input validation
/** Body and query schemas used at both lifecycle client boundaries. */

import { z } from 'zod'
import {
  lifecycleIdSchema as id,
  LIFECYCLE_CLOSE_OUTCOMES,
  LIFECYCLE_FLOW_KINDS,
  LIFECYCLE_LEASE_MAX_SECONDS,
  LIFECYCLE_RESOURCE_DESIRES,
  LIFECYCLE_RESOURCE_KINDS,
  LIFECYCLE_RESOURCE_OBSERVATIONS,
  type LifecycleFlowMove,
  lifecycleStageFailureWindowAllowed,
} from '../../../shared/lifecycle-contract.ts'
import {
  LIFECYCLE_STAGE_STATUSES,
  LIFECYCLE_STAGES,
  lifecycleSubStepsFor,
} from '../../../shared/lifecycle-stages.ts'
import {
  LIFECYCLE_ATTEMPTS_PAGE_LIMIT,
  LIFECYCLE_CHANGES_PAGE_LIMIT,
  LIFECYCLE_CLAIMS_PAGE_LIMIT,
  LIFECYCLE_OBLIGATIONS_PAGE_LIMIT,
  LIFECYCLE_RESOURCES_PAGE_LIMIT,
  LIFECYCLE_STEP_TEXTS_PAGE_LIMIT,
} from '../../../shared/record-paging-contract.ts'
import { TASK_FLOW_STAGE_LIST_WORKFLOW_KEYS_MAX } from './record-task-flow-contract.ts'

const page = (cap: number) =>
  z.object({
    limit: z.coerce.number().int().min(1).max(cap),
    after: id.optional(),
  })
const lease = z.object({
  session: z.string().min(1),
  machine: z.string().min(1),
  ttlSeconds: z.number().int().min(1).max(LIFECYCLE_LEASE_MAX_SECONDS),
})
const attempt = z
  .object({
    session: z.string().min(1),
    epoch: z.number().int().nonnegative(),
    stage: z.enum(LIFECYCLE_STAGES),
    step: z.string().nullable().optional(),
    attempt: z.number().int().min(1),
    status: z.enum(LIFECYCLE_STAGE_STATUSES),
    outputs: z.unknown().optional(),
    error: z.string().nullable().optional(),
    remedy: z.string().nullable().optional(),
    idempotencyKey: z.string().nullable().optional(),
    waitName: z.string().nullable().optional(),
    waitPayload: z.unknown().optional(),
    startedAt: z.iso.datetime().nullable().optional(),
    endedAt: z.iso.datetime().nullable().optional(),
  })
  .superRefine((value, context) => {
    if (value.step === null || value.step === undefined) return
    const allowed = lifecycleSubStepsFor(value.stage)
    if (!allowed?.some((candidate) => candidate === value.step))
      context.addIssue({
        code: 'custom',
        path: ['step'],
        message: `step does not belong to lifecycle stage ${value.stage}`,
      })
  })
const resourceIntent = z
  .object({
    session: z.string().min(1),
    epoch: z.number().int().nonnegative(),
    machine: z.string().min(1),
    kind: z.enum(LIFECYCLE_RESOURCE_KINDS),
    parentId: id.nullable().optional(),
    name: z.string().nullable().optional(),
    path: z.string().nullable().optional(),
    branch: z.string().nullable().optional(),
    desired: z.enum(LIFECYCLE_RESOURCE_DESIRES),
    observed: z.enum(LIFECYCLE_RESOURCE_OBSERVATIONS),
    undo: z.unknown().optional(),
  })
  .superRefine((value, context) => {
    if (value.parentId && !value.name?.trim())
      context.addIssue({
        code: 'custom',
        path: ['name'],
        message: 'a child lifecycle resource requires a non-empty name',
      })
  })
const resourceObservation = z.object({
  session: z.string().min(1),
  epoch: z.number().int().nonnegative(),
  machine: z.string().min(1),
  observed: z.enum(LIFECYCLE_RESOURCE_OBSERVATIONS),
  desired: z.enum(LIFECYCLE_RESOURCE_DESIRES).optional(),
  undo: z.unknown().optional(),
  renameBranch: z.object({ from: z.string().min(1), to: z.string().min(1) }).optional(),
})
const claimTake = z.object({
  holder_kind: z.literal('attempt'),
  holder_id: z.string().min(1),
  machine: z.string().min(1),
  live_until: z.iso.datetime().nullable().optional(),
})
const claimClear = z.object({ machine: z.string().min(1) })

const session = z.string().min(1)
const fence = z.object({ session, epoch: z.number().int().nonnegative() })

const moveId = id.transform((value) => value.toLowerCase())
const target = z.union([z.literal('open'), moveId])
const stamp = z.iso.datetime()
const slug = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
const named = z.object({ attemptId: moveId })
/** The hosted record refuses a bare string in a JSON column, so both stores refuse it here. */
const json = z.json().refine((value) => typeof value !== 'string')
function validMove(
  value: Pick<LifecycleFlowMove, 'wait' | 'close' | 'open' | 'resume' | 'record'>,
) {
  return (
    (!value.wait || !(value.close || value.open || value.resume)) &&
    (!value.record || !(value.close || value.open))
  )
}

const move = fence
  .extend({
    expect: named.extend({ updatedAt: stamp }).optional(),
    record: named.extend({ outputs: json }).optional(),
    pin: z
      .object({
        mode: slug.optional(),
        workflowVersionId: moveId,
        catalogueVersionId: moveId,
        arguments: z.record(z.string(), z.json()),
        stepPlan: json,
      })
      .optional(),
    round: z.object({ id: moveId }).optional(),
    open: z
      .object({
        stage: z.enum(LIFECYCLE_STAGES),
        step: slug,
        idempotencyKey: z.string().min(1),
        resetStage: z.literal(true).optional(),
        outputs: json.optional(),
      })
      .optional(),
    close: named
      .extend({
        status: z.enum(['done', 'failed']),
        outputs: json,
        endedAt: stamp,
      })
      .optional(),
    wait: named.extend({ name: z.string().min(1), payload: json }).optional(),
    resume: named.extend({ outputs: json }).optional(),
    obligations: z
      .object({
        add: z
          .array(
            z.object({
              target,
              id: moveId,
              stepOrdinal: z.number().int(),
              stepSlug: slug,
              floor: z.string(),
              requirePullRequest: z.boolean(),
              expectedExitCode: z.number().int(),
              expectedStatus: z.string(),
              floorDeferrable: z.boolean(),
              reason: z.string(),
              sessionId: z.string().nullable(),
              createdAt: stamp,
              operatorRuling: z.boolean(),
            }),
          )
          .optional(),
        satisfy: z
          .array(
            z.object({
              id: moveId,
              satisfiedAt: stamp,
              satisfiedStepOrdinal: z.number().int(),
              satisfiedStepSlug: slug,
              satisfiedEvidence: z.array(z.json()).nullable(),
            }),
          )
          .optional(),
        abandon: z
          .array(z.object({ id: moveId, abandonedAt: stamp, abandonedReason: z.string() }))
          .optional(),
      })
      .optional(),
    texts: z
      .object({
        add: z
          .array(
            z.object({
              id: moveId,
              target,
              stepOrdinal: z.number().int(),
              stepSlug: slug,
              body: z.string(),
              createdAt: stamp,
            }),
          )
          .optional(),
        remove: z.array(moveId).optional(),
      })
      .optional(),
    copies: z
      .array(
        z.object({
          id: moveId,
          target,
          workflowTextRecordId: moveId,
          taskDocumentReference: z.string(),
          copiedAt: stamp,
        }),
      )
      .optional(),
  })
  .refine(validMove)
  .refine((value) => !value.round || Boolean(value.expect && value.close && value.open))
  .refine((value) => !value.round || !(value.texts || value.copies || value.obligations?.satisfy))

export const lifecycleInput = {
  id,
  changes: page(LIFECYCLE_CHANGES_PAGE_LIMIT).extend({
    projectId: id,
    number: z.coerce.number().int().positive().optional(),
    taskKey: z.string().min(1).optional(),
    failedAfterLand: z.stringbool().optional(),
    open: z.stringbool().optional(),
  }),
  flows: page(LIFECYCLE_CHANGES_PAGE_LIMIT).extend({
    projectId: id.optional(),
    session: z.string().min(1).optional(),
    taskKeys: z.array(z.string().min(1)).max(TASK_FLOW_STAGE_LIST_WORKFLOW_KEYS_MAX).optional(),
    keyless: z.stringbool().optional(),
    open: z.stringbool().optional(),
    updatedSince: z.iso.datetime({ offset: true }).optional(),
  }),
  move,
  obligations: page(LIFECYCLE_OBLIGATIONS_PAGE_LIMIT),
  stepTexts: page(LIFECYCLE_STEP_TEXTS_PAGE_LIMIT),
  attempts: page(LIFECYCLE_ATTEMPTS_PAGE_LIMIT),
  resources: page(LIFECYCLE_RESOURCES_PAGE_LIMIT),
  claims: page(LIFECYCLE_CLAIMS_PAGE_LIMIT),
  since: z.iso
    .datetime()
    .refine((value) => lifecycleStageFailureWindowAllowed(Date.parse(value), Date.now())),
  lease,
  renew: lease.omit({ machine: true }).extend({ epoch: fence.shape.epoch }),
  fence,
  attempt,
  resourceIntent,
  resourceObservation,
  claimTake,
  claimClear,
  assignment: fence
    .extend({
      taskKey: z.string().min(1),
      kind: z.enum(LIFECYCLE_FLOW_KINDS),
      move: z
        .object(move.shape)
        .omit({ session: true, epoch: true, round: true })
        .required({ expect: true, close: true, open: true, pin: true })
        .extend({ pin: move.shape.pin.unwrap().extend({ mode: z.enum(LIFECYCLE_FLOW_KINDS) }) })
        .refine(validMove)
        .optional(),
    })
    .refine(({ kind, move }) => move === undefined || move.pin.mode === kind),
  openFlow: z.object({
    projectId: id,
    session,
    machine: z.string().min(1),
    compose: z.boolean().optional(),
  }),
  openChange: z.object({ projectId: id, taskKey: z.string().min(1), mode: z.string().min(1) }),
  close: fence.extend({ outcome: z.enum(LIFECYCLE_CLOSE_OUTCOMES) }),
}

export function missingChildResourceName(error: z.ZodError) {
  return error.issues.some(
    (issue) => issue.path.length === 1 && issue.path[0] === 'name' && issue.code === 'custom',
  )
}
