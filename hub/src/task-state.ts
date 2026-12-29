import { z } from 'zod'
import { parseOrchestratorJson } from './orch.ts'
import { TaskStateItemSchema } from './task-state-item.ts'

const TaskStateSchema = z.object({ items: z.array(TaskStateItemSchema) })

/** The stored context items of one task, read through the orchestrator that owns them. */
export const readTaskState = (key: string) =>
  parseOrchestratorJson(['agent', 'context', 'show', '--task', key, '--json'], TaskStateSchema)
