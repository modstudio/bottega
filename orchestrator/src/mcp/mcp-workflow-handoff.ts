import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { db } from '../database/db.ts'
import { resolveGateIdentifier } from '../gate/gate-identifier.ts'
import { checkCommandProjectSpace } from '../record/record-command-space.ts'
import { resolveRunIdentifier } from '../run/run-identifier.ts'
import type { CommitCountPort } from '../workflow/workflow-compose-branch.ts'
import { resolveWorkflowLiveAutonomy } from '../workflow/workflow-cursor-live-autonomy.ts'
import {
  mcpWorkflowCursorContext,
  resolveWorkflowCursorContext,
  selectWorkflowCommandCursor,
} from '../workflow/workflow-cursor-selection.ts'
import { handoffWorkflow } from '../workflow/workflow-handoff.ts'
import { productionWorkflowLifecycleAttemptPorts } from '../workflow/workflow-lifecycle-attempt-ports.ts'
import { resolveOfferedArtifacts } from '../workflow/workflow-offered-artifacts.ts'
import { productionWorkflowFloorPorts } from '../workflow/workflow-production-floor-ports.ts'
import { productionWorkflowStageExitPorts } from '../workflow/workflow-stage-exit-ports.ts'
import type { HubTaskLookup } from '../workflow/workflow-task-reference.ts'

type HandoffToolPorts = { hubTaskLookup?: HubTaskLookup; commitCount?: CommitCountPort }

export function registerWorkflowHandoffTool(
  server: McpServer,
  ports: HandoffToolPorts,
  text: (value: unknown) => { content: Array<{ type: 'text'; text: string }> },
): void {
  server.registerTool(
    'handoff_workflow',
    {
      description:
        'Close one keyed workflow cursor and atomically open a named successor for the same key.',
      inputSchema: z.object({
        workflow: z.string().trim().min(1),
        cursor: z.number().int().positive(),
        project: z.string().trim().min(1),
        reason: z.string().trim().min(1),
        mode: z.string().trim().min(1).optional(),
        args: z.record(z.string(), z.string()).optional(),
        gate: z.union([z.number().int().positive(), z.uuid()]).optional(),
        run: z.union([z.number().int().positive(), z.string().trim().min(1)]).optional(),
        artifact: z
          .union([z.string().trim().min(1), z.array(z.string().trim().min(1)).min(1)])
          .optional(),
        task: z.string().trim().min(1).optional(),
      }),
    },
    async ({ workflow, cursor, project, reason, mode, args = {}, gate, run, artifact, task }) => {
      const baseContext = mcpWorkflowCursorContext()
      const row = (await selectWorkflowCommandCursor(
        { project },
        cursor,
        baseContext,
        db(),
        checkCommandProjectSpace,
      ))!
      const context = await resolveWorkflowCursorContext(
        project,
        { ...args, key: row.workflow_key },
        baseContext,
        ports.hubTaskLookup,
        row,
      )
      const live = await resolveWorkflowLiveAutonomy({
        slug: workflow,
        project,
        mode,
        args,
        context,
      })
      return text(
        await handoffWorkflow({
          row,
          workflow,
          mode,
          args,
          reason,
          context,
          live,
          commitCount: ports.commitCount,
          evidence: {
            gate: gate === undefined ? undefined : resolveGateIdentifier(db(), gate),
            run: run === undefined ? undefined : resolveRunIdentifier(db(), run),
            artifacts: resolveOfferedArtifacts(db(), artifact),
            task,
          },
          floorPorts: productionWorkflowFloorPorts(),
          stageExitPorts: productionWorkflowStageExitPorts(project, db()),
          lifecycleAttemptPorts: productionWorkflowLifecycleAttemptPorts(project, db()),
        }),
      )
    },
  )
}
