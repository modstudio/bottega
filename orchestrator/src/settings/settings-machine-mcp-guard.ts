// concern: settings-machine-mcp-guard
/** Applies the credential guard to exactly the stores and placements owned by the renderer. */

import {
  credentialLinesFromRead,
  type HarnessMcpFinding,
  harnessMcpFindingLine,
  harnessMcpFindings,
} from '../mcp/mcp-credential-literal.ts'
import { readMcpConfigResult } from '../mcp/mcp-probe.ts'
import type { Project } from '../project/projects.ts'
import {
  type DeclaredMcpProject,
  declaredMcpHarnessStorePlan,
  declaredMcpPlacement,
  type SelectedDeclaredMcpServers,
} from './settings-machine-declared-mcp.ts'

export function declaredMcpGuardFindings(
  environment: NodeJS.ProcessEnv,
  projects: readonly DeclaredMcpProject[],
  selection?: SelectedDeclaredMcpServers,
): HarnessMcpFinding[] {
  const placement = declaredMcpPlacement(projects, undefined, selection)
  return harnessMcpFindings(declaredMcpHarnessStorePlan(environment, placement))
}

export function registeredMcpGuardLines(
  environment: NodeJS.ProcessEnv,
  projects: readonly Project[],
): string[] {
  const declared = projects.map((project) => ({
    name: project.name,
    path: project.path,
    declarations: project.settings.mcp?.servers ?? [],
  }))
  return [
    ...declaredMcpGuardFindings(environment, declared).map(
      (finding) => `WARNING ${harnessMcpFindingLine(finding)}`,
    ),
    ...projects.flatMap((project) => {
      const read = readMcpConfigResult(project.path)
      return read.ok ? [] : credentialLinesFromRead(project.name, read)
    }),
  ]
}
