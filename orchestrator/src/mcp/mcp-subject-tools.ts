// concern: mcp-subject-tools
/** Exposes subject services through MCP without owning subject policy. */
import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { SubjectDefinitionSchema } from '../../../shared/subjects.ts'
import { subjectCommandSelection } from '../subject/subject-command-space.ts'
import {
  addSubject,
  defineSubject,
  renameSubject,
  reorderSubjects,
  retireSubject,
} from '../subject/subjects.ts'

const text = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
})
const project = z.string().trim().min(1)
const reference = z
  .string()
  .trim()
  .min(1)
  .describe('Subject UUID or current name within the project.')
const definition = SubjectDefinitionSchema

export function registerSubjectTools(server: McpServer): void {
  server.registerTool(
    'list_subjects',
    {
      description: 'List a project subject catalogue in its explicit order.',
      inputSchema: z.object({ project, include_retired: z.boolean().optional() }),
    },
    async ({ project, include_retired }) =>
      text(await (await subjectCommandSelection(project)).read(include_retired ?? false)),
  )
  server.registerTool(
    'add_subject',
    {
      description: 'Append a subject to a project catalogue.',
      inputSchema: z.object({ project, name: z.string().trim().min(1), definition }),
    },
    async (input) => {
      await subjectCommandSelection(input.project)
      return text(await addSubject(input))
    },
  )
  server.registerTool(
    'rename_subject',
    {
      description: 'Rename a project subject selected by UUID or current name.',
      inputSchema: z.object({ project, subject: reference, name: z.string().trim().min(1) }),
    },
    async ({ project, subject, name }) => {
      const { resolve } = await subjectCommandSelection(project)
      return text(await renameSubject(project, (await resolve(subject)).id, name))
    },
  )
  server.registerTool(
    'define_subject',
    {
      description: 'Change a project subject one-line definition.',
      inputSchema: z.object({ project, subject: reference, definition }),
    },
    async ({ project, subject, definition }) => {
      const { resolve } = await subjectCommandSelection(project)
      return text(await defineSubject(project, (await resolve(subject)).id, definition))
    },
  )
  server.registerTool(
    'reorder_subjects',
    {
      description: 'Set the complete order of every non-retired subject in a project.',
      inputSchema: z.object({ project, subjects: z.array(reference) }),
    },
    async ({ project, subjects }) => {
      const { resolve } = await subjectCommandSelection(project)
      const ids = await Promise.all(subjects.map(async (subject) => (await resolve(subject)).id))
      return text(await reorderSubjects(project, ids))
    },
  )
  server.registerTool(
    'retire_subject',
    {
      description: 'Retire a project subject without deleting it.',
      inputSchema: z.object({ project, subject: reference }),
    },
    async ({ project, subject }) => {
      const { resolve } = await subjectCommandSelection(project)
      return text(await retireSubject(project, (await resolve(subject)).id))
    },
  )
}
