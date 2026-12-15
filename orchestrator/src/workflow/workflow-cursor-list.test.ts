import { expect, test } from 'bun:test'
import { PLATFORM_NAME } from '../../../shared/brand.ts'
import { renderWorkflowCursorLine } from './workflow-cursor-format.ts'

// Lifecycle class A1.8 · bottega#3177 · flips in slice 7
test.failing("a cursor listing marks which rows belong to the caller's session by default", () => {
  const line = renderWorkflowCursorLine({
    id: 7,
    workflow_slug: 'ship-task',
    mode_slug: 'default',
    workflow_key: 'DEV-2905',
    project: PLATFORM_NAME,
    ordinal: 0,
    total_steps: 2,
    step_slug: 'implement',
    state: 'running',
    next_slug: 'review',
    session_id: 'caller-session',
  } as Parameters<typeof renderWorkflowCursorLine>[0] & { session_id: string })

  expect(line).toContain('caller-session')
})
