// concern: one legacy plan conversion request
import { z } from 'zod'
import { lifecycleIdSchema } from '../../../shared/lifecycle-contract.ts'
import { LIFECYCLE_STAGES } from '../../../shared/lifecycle-stages.ts'

export const lifecycleConversionInput = z.object({
  projectId: lifecycleIdSchema,
  cursorId: lifecycleIdSchema,
  revision: z.number().int().nonnegative(),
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
      stepPlan: z.unknown(),
      stage: z.enum(LIFECYCLE_STAGES),
      trail: z.array(z.unknown()),
    })
    .optional(),
})

export type LifecycleConversion = z.infer<typeof lifecycleConversionInput>

export type LifecycleConversionResult =
  | { action: 'convert'; kind: LifecycleConversion['kind'] }
  | { action: 'abandon' | 'skip' | 'failed'; reason: string }
