// concern: mcp
/** Registers workflow ruling tools and applies their task context effects. */
import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { answerRecordShape, assertRecordShape } from '../../../shared/record-shape.ts'
import type { ContextMomentPorts } from '../doc/context-moment-adapter.ts'
import {
  forOverrideCodeSchema,
  requireUserForBinding,
} from '../refusal-override/override-binding.ts'
import { isFlowCursor } from '../workflow/flow-cursor-row.ts'
import { workflowQuestionContextMoment } from '../workflow/workflow-context-moment.ts'
import { awaitWorkflowRuling } from '../workflow/workflow-cursor.ts'
import { ruleWorkflow } from '../workflow/workflow-cursor-ruling.ts'
import type { HubTaskLookup } from '../workflow/workflow-task-reference.ts'
import { collectContextMomentReports, resultWithContextReports } from './mcp-context-reports.ts'
import { resolveMcpLinkedWorkflowCursor } from './mcp-workflow-cursor.ts'

export type McpWorkflowContextPorts = {
  hubTaskLookup?: HubTaskLookup
  contextMomentPorts?: ContextMomentPorts
}

function registerAwaitWorkflowRulingTool(server: McpServer, ports: McpWorkflowContextPorts): void {
  server.registerTool(
    'await_workflow_ruling',
    {
      description: 'Record that the workflow is paused on a question for the operator.',
      inputSchema: z.object({
        slug: z.string().trim().min(1),
        project: z.string().trim().min(1),
        mode: z.string().trim().min(1).optional(),
        args: z.record(z.string(), z.string()).optional(),
        question: z.string().trim().min(1),
        cursor: z.number().int().positive().optional(),
      }),
    },
    async ({ slug, project, mode, args, question, cursor }) => {
      const shapedQuestion = assertRecordShape('open question', question)
      const { context, effectiveMode } = await resolveMcpLinkedWorkflowCursor(
        slug,
        project,
        mode,
        args ?? {},
        cursor,
        'await_workflow_ruling',
        'pass the mode argument',
        ports.hubTaskLookup,
      )
      const notices: string[] = []
      const result = await awaitWorkflowRuling(
        slug,
        project,
        effectiveMode,
        args ?? {},
        shapedQuestion,
        { ...context, flowTakeoverNotice: (line) => notices.push(line) },
        undefined,
        undefined,
        cursor,
      )
      return resultWithContextReports(result, notices)
    },
  )
}

function registerRuleWorkflowTool(server: McpServer, ports: McpWorkflowContextPorts): void {
  server.registerTool(
    'rule_workflow',
    {
      description: 'Record a ruling and resume the workflow on the same step.',
      inputSchema: z.object({
        slug: z.string().trim().min(1),
        project: z.string().trim().min(1),
        mode: z.string().trim().min(1).optional(),
        args: z.record(z.string(), z.string()).optional(),
        ruling: z.string().trim().min(1),
        from_operator: z.boolean().optional(),
        for_override: forOverrideCodeSchema.optional(),
        cursor: z.number().int().positive().optional(),
      }),
    },
    async ({ slug, project, mode, args, ruling, from_operator, for_override, cursor }) => {
      const operatorRuled = Boolean(from_operator)
      requireUserForBinding(for_override, operatorRuled)
      const shapedRuling = assertRecordShape(answerRecordShape(operatorRuled), ruling)
      const { context, effectiveMode, selectedRow } = await resolveMcpLinkedWorkflowCursor(
        slug,
        project,
        mode,
        args ?? {},
        cursor,
        'rule_workflow',
        'pass the mode argument',
        ports.hubTaskLookup,
      )
      const result = await ruleWorkflow(
        slug,
        project,
        effectiveMode,
        args ?? {},
        shapedRuling,
        operatorRuled,
        'mcp',
        context,
        undefined,
        cursor,
        for_override ?? null,
      )
      return resultWithContextReports(
        result,
        await collectContextMomentReports(
          workflowQuestionContextMoment({
            taskKey: context.workflowKey,
            cursorProject: isFlowCursor(selectedRow) ? project : undefined,
            cursorRecordId: result.cursorRecordId,
            questionId: result.questionId,
            operatorRuled,
            text: shapedRuling,
          }),
          ports.contextMomentPorts,
        ),
      )
    },
  )
}

export function registerWorkflowContextTools(
  server: McpServer,
  ports: McpWorkflowContextPorts,
): void {
  registerAwaitWorkflowRulingTool(server, ports)
  registerRuleWorkflowTool(server, ports)
}
