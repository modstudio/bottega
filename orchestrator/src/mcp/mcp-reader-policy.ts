// concern: mcp-reader-policy
/** Decides which project MCP tools a reading or writing job may call. */

import type { CallToolResult } from '@modelcontextprotocol/client'
import type { Project } from '../project/projects.ts'

export type ReaderToolDecision = {
  name: string
  readOnlyHint: boolean | undefined
  server: string
  projectServer: string
  registeredTools: readonly string[]
}

export type ProjectToolPolicy = 'reader' | 'writer'

export type ProjectToolPolicyFacts = {
  policy: ProjectToolPolicy
  facts: Omit<ReaderToolDecision, 'name' | 'readOnlyHint'>
}

type ToolPolicyProject = Pick<Project, 'name' | 'settings'>

/** Assemble the register facts used by both MCP policy proxies. */
export function projectToolPolicyFacts(
  project: ToolPolicyProject,
  server: string,
  policy: ProjectToolPolicy,
): ProjectToolPolicyFacts {
  return {
    policy,
    facts: {
      server,
      projectServer: project.settings.mcpServer ?? project.name,
      registeredTools:
        project.settings.mcp?.[policy === 'reader' ? 'reader_tools' : 'writer_tools']?.[server] ??
        [],
    },
  }
}

/** Render the shared refusal returned when a policy withholds a tool. */
export function refusedToolCall(name: string, policy: ProjectToolPolicy): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: `${policy === 'reader' ? 'Reading' : 'Writing'} job may not call tool ${JSON.stringify(name)}.`,
      },
    ],
  }
}

/** Accept a registered name on any server, or an exact read-only hint from the project server. */
export function readerMayCallTool(input: ReaderToolDecision): boolean {
  return (
    input.registeredTools.includes(input.name) ||
    (input.server === input.projectServer && input.readOnlyHint === true)
  )
}

/** Accept only a tool whose exact name the project register grants to writers. */
export function writerMayCallTool(input: ReaderToolDecision): boolean {
  return input.registeredTools.includes(input.name)
}
