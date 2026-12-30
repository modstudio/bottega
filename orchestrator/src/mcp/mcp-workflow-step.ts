// concern: MCP workflow step adapter
/** Registers step fetch with live autonomy resolved for the selected cursor composition. */

import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { checkCommandProjectSpace } from '../record/record-command-space.ts'
import { parseAutonomy } from '../workflow/autonomy.ts'
import {
  type CommitCountPort,
  readCommitsPastLanding,
} from '../workflow/workflow-compose-branch.ts'
import { resolveWorkflowLiveAutonomy } from '../workflow/workflow-cursor-live-autonomy.ts'
import { resolveMcpCursorContext } from '../workflow/workflow-cursor-selection.ts'
import { getWorkflowStepWithCursor } from '../workflow/workflow-cursor-serve.ts'
import { renderWorkflowStep } from '../workflow/workflow-render.ts'
import { resolveWorkflowStepReference } from '../workflow/workflow-step-reference.ts'
import type { HubTaskLookup } from '../workflow/workflow-task-reference.ts'
import { getWorkflowStep, workflowModeStepLists } from '../workflow/workflows.ts'
import { resolveMcpLinkedWorkflowCursor } from './mcp-workflow-cursor.ts'

const inputSchema = z.object({
  slug: z.string().trim().min(1),
  project: z.string().trim().min(1),
  step: z.string().trim().min(1),
  mode: z.string().trim().min(1).optional(),
  args: z.record(z.string(), z.string()).optional(),
  autonomy: z.string().optional(),
  cursor: z.number().int().positive().optional(),
})

async function workflowStep(
  input: z.infer<typeof inputSchema>,
  commitCount: CommitCountPort,
  hubTaskLookup?: HubTaskLookup,
) {
  const { slug, project, step, mode, args, autonomy, cursor } = input
  if (cursor === undefined) await checkCommandProjectSpace(project)
  const workflowArgs = args ?? {}
  const resolved = cursor
    ? await resolveMcpLinkedWorkflowCursor(
        slug,
        project,
        mode,
        workflowArgs,
        cursor,
        'get_workflow_step',
        'pass the mode argument',
        hubTaskLookup,
      )
    : undefined
  const context =
    resolved?.context ?? (await resolveMcpCursorContext(project, workflowArgs, hubTaskLookup))
  const effectiveMode = resolved?.effectiveMode ?? mode
  const stepSlug = effectiveMode
    ? step
    : resolveWorkflowStepReference(step, workflowModeStepLists(slug, project))
  const session = parseAutonomy(autonomy, 'session')
  const live = await resolveWorkflowLiveAutonomy({
    slug,
    project,
    mode: effectiveMode,
    args: workflowArgs,
    context,
    cursor,
    session,
    step: effectiveMode ? undefined : stepSlug,
  })
  const result = effectiveMode
    ? await getWorkflowStepWithCursor(
        slug,
        project,
        stepSlug,
        workflowArgs,
        effectiveMode,
        context,
        undefined,
        live,
        cursor,
        commitCount,
      )
    : getWorkflowStep(slug, project, stepSlug, workflowArgs, undefined, { mode }, live.resolution)
  return {
    content: [{ type: 'text' as const, text: renderWorkflowStep(result) }],
  }
}

export function registerWorkflowStepTool(
  server: McpServer,
  commitCount: CommitCountPort = readCommitsPastLanding,
  hubTaskLookup?: HubTaskLookup,
): void {
  server.registerTool(
    'get_workflow_step',
    {
      description:
        'Fetch one workflow step body with argument substitutions applied. Step accepts a slug or a 1-based position from compose_workflow. Pass mode so the workflow cursor applies: fetching step 1 opens the workflow, fetching the current step resumes it, and a step ahead of the cursor is refused. Close a step and receive the next one with next_workflow_step.',
      inputSchema,
    },
    (input) => workflowStep(input, commitCount, hubTaskLookup),
  )
}
