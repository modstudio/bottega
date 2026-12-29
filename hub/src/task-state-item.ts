// concern: task-state-item
/** The stored context item as task state is read, from the orchestrator or the record. */
import { z } from 'zod'
import { CONTEXT_ITEM_KINDS } from '../../shared/context-item-vocabulary.ts'

export const TaskStateItemSchema = z.object({
  id: z.string(),
  kind: z.enum(CONTEXT_ITEM_KINDS),
  body: z.string(),
  updatedAt: z.string(),
})
