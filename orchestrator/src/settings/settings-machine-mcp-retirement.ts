// concern: settings-machine-mcp-retirement
/** Owns deciding and applying retirement of entries launched by the former environment shim. */

import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { hasEnvironmentLaunchReference, launchStringsOf } from '../mcp/mcp-credential-literal.ts'
import { applySettingsWrite, planSettingsWrite } from './settings-write.ts'

type JsonObject = Record<string, unknown>

function object(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : {}
}

/** Names entries launched through the retired mcp-run shim. */
export function retiredEnvironmentLaunchEntries(servers: unknown): string[] {
  return Object.entries(object(servers)).flatMap(([name, raw]) => {
    const server = object(raw)
    return launchStringsOf(server).some(hasEnvironmentLaunchReference) ? [name] : []
  })
}

export type RetiredProjectMcpResult = {
  target: string
  changed: boolean
  detail?: string
  refused?: boolean
}

/** Retire former environment launches from one project file with a guarded state backup. */
export function retireProjectMcpFile(input: {
  path: string
  environment: NodeJS.ProcessEnv
  check: boolean
}): RetiredProjectMcpResult | null {
  if (!existsSync(input.path)) return null
  const target = `MCP retired launches ${input.path}`
  if (lstatSync(input.path).isSymbolicLink()) {
    return {
      target,
      changed: false,
      refused: true,
      detail: `refusing to rewrite symbolic link ${input.path}`,
    }
  }
  const config = object(JSON.parse(readFileSync(input.path, 'utf8')))
  const retired = retiredEnvironmentLaunchEntries(config.mcpServers)
  if (retired.length === 0) return { target, changed: false }
  const retiredNames = new Set(retired)
  config.mcpServers = Object.fromEntries(
    Object.entries(object(config.mcpServers)).filter(([name]) => !retiredNames.has(name)),
  )
  const plan = planSettingsWrite(input.path, `${JSON.stringify(config, null, 2)}\n`)
  if (input.check) {
    return {
      target,
      changed: plan.currentText !== plan.renderedText,
      detail: `would retire mcp-run entries ${retired.join(', ')}`,
    }
  }
  const applied = applySettingsWrite(plan, input.environment)
  return {
    target,
    changed: applied.written,
    detail: `retired mcp-run entries ${retired.join(', ')}; backup ${applied.backup}`,
  }
}
