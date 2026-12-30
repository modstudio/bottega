import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { typedBoardClaimList } from '../board/board-claim-space-list.ts'
import {
  boardCommandSpace,
  checkBoardClaimCommandSpace,
  checkBoardClaimProjectSpace,
} from '../board/board-command-space.ts'
import {
  boardClaimList,
  boardClaimRelease,
  boardClaimReleaseTask,
  boardClaimRenew,
  boardClaimTake,
} from '../board/board-operations.ts'
import { checkedRunIdentifier } from '../run/run-command-space.ts'

const result = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
})

export const BOARD_CLAIM_TOOL_NAMES = [
  'board_claim_take',
  'board_claim_renew',
  'board_claim_release',
  'board_claim_list',
  'board_claim_release_task',
] as const

const [takeTool, renewTool, releaseTool, listTool, releaseTaskTool] = BOARD_CLAIM_TOOL_NAMES

export function registerBoardClaimTools(server: McpServer): void {
  server.registerTool(
    takeTool,
    {
      description:
        'Take or renew a path or resource claim. Task claims follow workflow compose and workflow next.',
      inputSchema: z.object({
        subject: z.string().min(1),
        duration_ms: z.number().int().positive().optional(),
        run_record_id: z.union([z.number().int().positive(), z.string().min(1)]).optional(),
        note: z.string().optional(),
        project: z.string().min(1).optional(),
        force: z.boolean().optional(),
      }),
    },
    async (input) => {
      await checkBoardClaimProjectSpace(input.project)
      return result(
        await boardClaimTake({
          subject: input.subject,
          durationMs: input.duration_ms,
          runId:
            input.run_record_id === undefined
              ? undefined
              : await checkedRunIdentifier(input.run_record_id),
          note: input.note,
          project: input.project,
          force: input.force,
        }),
      )
    },
  )
  server.registerTool(
    renewTool,
    {
      description: 'Renew a live coordination claim.',
      inputSchema: z.object({ id: z.string().min(1) }),
    },
    async ({ id }) => {
      await checkBoardClaimCommandSpace(id)
      return result(await boardClaimRenew(id))
    },
  )
  server.registerTool(
    releaseTool,
    {
      description:
        'Release a live path or resource claim. Use workflow next to finish or workflow abandon to release a task claim.',
      inputSchema: z.object({ id: z.string().min(1) }),
    },
    async ({ id }) => {
      await checkBoardClaimCommandSpace(id)
      return result(await boardClaimRelease(id))
    },
  )
  server.registerTool(
    listTool,
    {
      description: 'List coordination claims for a project.',
      inputSchema: z.object({ project: z.string().min(1).optional(), all: z.boolean().optional() }),
      annotations: { readOnlyHint: true },
    },
    async ({ project, all }) => {
      if (project) await checkBoardClaimProjectSpace(project)
      const space = await boardCommandSpace()
      return result(
        space
          ? await typedBoardClaimList(space, project, all ?? false)
          : await boardClaimList(project, all ?? false),
      )
    },
  )
  server.registerTool(
    releaseTaskTool,
    {
      description: 'Release live claims for a closed task.',
      inputSchema: z.object({ key: z.string().min(1), project: z.string().min(1) }),
    },
    async ({ key, project }) => {
      await checkBoardClaimProjectSpace(project)
      return result(await boardClaimReleaseTask(key, project))
    },
  )
}
