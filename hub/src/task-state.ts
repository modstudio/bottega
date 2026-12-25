import { z } from 'zod'
import { CONTEXT_ITEM_KINDS } from '../../shared/context-item-vocabulary.ts'
import { parseOrchestratorJson } from './orch.ts'

const TaskStateSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(CONTEXT_ITEM_KINDS),
      body: z.string(),
      updatedAt: z.string(),
    }),
  ),
})

/** The stored context items of one task, read through the orchestrator that owns them. */
export const readTaskState = (key: string) =>
  parseOrchestratorJson(['agent', 'context', 'show', '--task', key, '--json'], TaskStateSchema)
