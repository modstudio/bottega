// concern: one legacy plan conversion request
import { z } from 'zod'
import { lifecycleIdSchema } from '../../../shared/lifecycle-contract.ts'
import { LIFECYCLE_STAGES } from '../../../shared/lifecycle-stages.ts'

const stepCondition = z.object({ step: z.string().min(1), outcome: z.array(z.string()) })
const closedStep = z.object({
  n: z.number().int().positive(),
  slug: z.string().min(1),
  note: z.string(),
  at: z.iso.datetime({ offset: true }),
  review: z.literal(true).optional(),
  evidence: z.array(z.object({ flag: z.string(), value: z.string() })).optional(),
  deferred: z.object({ id: z.string(), floor: z.string(), reason: z.string() }).optional(),
  satisfied: z.string().optional(),
  outcome: z.string().optional(),
  skipped: z
    .union([stepCondition, z.array(stepCondition).readonly(), z.object({ because: z.string() })])
    .optional(),
  reentered: z.object({ to: z.string(), pass: z.number().int() }).optional(),
})

export const lifecycleConversionInput = z.object({
  projectId: lifecycleIdSchema,
  cursorId: lifecycleIdSchema,
  revision: z.number().int().nonnegative(),
  workflow: z.string().min(1),
  cursorTaskKey: z.string().min(1),
  taskKey: z.string().min(1),
  state: z.string().min(1),
  kind: z.enum(['feature', 'epic']),
  localRun: z.boolean(),
  apply: z.boolean(),
  pin: z
    .object({
      workflowVersionId: lifecycleIdSchema,
      catalogueVersionId: lifecycleIdSchema,
      arguments: z.record(z.string(), z.string()),
      stepPlan: z.record(z.string().min(1), z.enum(['on', 'off'])).nullable(),
      stage: z.enum(LIFECYCLE_STAGES),
      trail: z.array(closedStep),
    })
    .optional(),
})

export type LifecycleConversion = z.infer<typeof lifecycleConversionInput>

export type LifecycleConversionResult =
  | { action: 'convert'; kind: LifecycleConversion['kind'] }
  | { action: 'abandon' | 'skip' | 'failed'; reason: string }
