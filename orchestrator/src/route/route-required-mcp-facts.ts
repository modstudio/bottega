// concern: route-required-mcp-facts
/** Reads the synchronous register and checkout facts needed by required-MCP routing. */

import type { RequiredMcpServer } from '../mcp/mcp-compatibility.ts'
import { latestMcpListing } from '../mcp/mcp-compatibility-record.ts'
import { type McpServerConfig, readMcpConfig } from '../mcp/mcp-probe.ts'
import {
  type Project,
  projectByName,
  projects,
  workerGrantedDeclaredServers,
} from '../project/projects.ts'

export function routingMcpFacts(
  requiredMcp: RequiredMcpServer | undefined,
  projectName: string | null | undefined,
): {
  mcpListing: ReturnType<typeof latestMcpListing>
  routeProject: Project | null
  requiredMcpConfig: McpServerConfig | undefined
  requiredMcpDeclared: boolean
  requiredMcpProject: Project | null
} {
  const requiredMcpProject = requiredMcp ? projectByName(requiredMcp.project) : null
  const requiredMcpDeclared = Boolean(
    requiredMcpProject &&
      requiredMcp &&
      workerGrantedDeclaredServers(requiredMcpProject, projects()).some(
        ({ declaration }) => declaration.name === requiredMcp.server,
      ),
  )
  return {
    mcpListing: requiredMcp ? latestMcpListing(requiredMcp.projectId, requiredMcp.server) : null,
    routeProject: projectName ? projectByName(projectName) : null,
    requiredMcpConfig:
      requiredMcpProject && !requiredMcpDeclared
        ? readMcpConfig(requiredMcpProject.path)[requiredMcp!.server]
        : undefined,
    requiredMcpDeclared,
    requiredMcpProject,
  }
}
