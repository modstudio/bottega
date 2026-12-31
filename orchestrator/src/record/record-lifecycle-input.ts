// concern: lifecycle input validation
/** Body and query schemas used at both lifecycle client boundaries. */
import { z } from 'zod'
import {
  lifecycleIdSchema as id,
  LIFECYCLE_CLOSE_OUTCOMES,
  LIFECYCLE_FLOW_KINDS,
  LIFECYCLE_RESOURCE_DESIRES,
  LIFECYCLE_RESOURCE_KINDS,
  LIFECYCLE_RESOURCE_OBSERVATIONS,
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
  LIFECYCLE_RESOURCES_PAGE_LIMIT,
} from '../../../shared/record-paging-contract.ts'
import { LIFECYCLE_LEASE_MAX_SECONDS } from './record-lifecycle.ts'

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

export const lifecycleInput = {
  id,
  changes: page(LIFECYCLE_CHANGES_PAGE_LIMIT).extend({
    projectId: id,
    taskKey: z.string().min(1).optional(),
    failedAfterLand: z.stringbool().optional(),
    open: z.stringbool().optional(),
  }),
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
  assignment: fence.extend({
    taskKey: z.string().min(1),
    kind: z.enum(LIFECYCLE_FLOW_KINDS),
  }),
  openFlow: z.object({ projectId: id, session, machine: z.string().min(1) }),
  openChange: z.object({ projectId: id, taskKey: z.string().min(1), mode: z.string().min(1) }),
  close: fence.extend({ outcome: z.enum(LIFECYCLE_CLOSE_OUTCOMES) }),
}

export function missingChildResourceName(error: z.ZodError) {
  return error.issues.some(
    (issue) => issue.path.length === 1 && issue.path[0] === 'name' && issue.code === 'custom',
  )
}
