// concern: settings-machine-declared-mcp-render
/** Coordinates render-or-skip decisions for every declared MCP harness store. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type DeclaredMcpProject,
  type DeclaredMcpRenderResult,
  declaredMcpHarnessStorePlan,
  declaredMcpPlacement,
  renderClaudeCodexDeclaredMcp,
  type SelectedDeclaredMcpServers,
  selectDeclaredMcpServers,
} from './settings-machine-declared-mcp.ts'
import { renderCheckoutDeclaredMcp } from './settings-machine-declared-mcp-checkouts.ts'
import { renderGooseDeclaredMcp } from './settings-machine-declared-mcp-goose.ts'
import { retireProjectMcpFile } from './settings-machine-mcp-retirement.ts'

type ResolvedServer = { name: string; url: string }

export function renderDeclaredMcpServers(input: {
  environment: NodeJS.ProcessEnv
  projects: readonly DeclaredMcpProject[]
  selection?: SelectedDeclaredMcpServers
  resolved: ReadonlyMap<string, ResolvedServer>
  installedHarnesses?: ReadonlySet<string>
  check: boolean
}): DeclaredMcpRenderResult[] {
  const selection = input.selection ?? selectDeclaredMcpServers(input.projects)
  const placement = declaredMcpPlacement(input.projects, PLATFORM_SLUG, selection)
  const stores = declaredMcpHarnessStorePlan(input.environment, placement)
  const installed = input.installedHarnesses ?? new Set(['claude', 'codex'])
  const skipped = ['claude', 'codex', 'goose', 'grok', 'opencode']
    .filter((harness) => !installed.has(harness))
    .map((harness) => ({
      target: `MCP ${harness}`,
      changed: false,
      detail: `${harness} not installed`,
      skipped: true,
    }))
  return [
    ...skipped,
    ...stores.projectFiles.flatMap((path) => {
      const result = retireProjectMcpFile({
        path,
        environment: input.environment,
        check: input.check,
      })
      return result ? [result] : []
    }),
    ...renderClaudeCodexDeclaredMcp({
      placement,
      stores,
      resolved: input.resolved,
      installedHarnesses: installed,
      check: input.check,
    }),
    ...(installed.has('goose')
      ? [
          renderGooseDeclaredMcp({
            store: stores.goose,
            declared: selection.renderable,
            managedNames: placement.managedNames,
            check: input.check,
          }),
        ]
      : []),
    ...renderCheckoutDeclaredMcp({
      placement,
      stores: stores.checkouts,
      harnesses: installed,
      check: input.check,
    }),
  ]
}
