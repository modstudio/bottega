// concern: mcp-upstream-runtime
/** Shared run-tree and environment scoping for MCP upstream processes. */

import { realpathSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { STATE_HOME_ENV } from '../../../shared/state-directory.ts'

export const MCP_UPSTREAM_INHERITED_ENV = [
  'PATH',
  'HOME',
  'LANG',
  'TMPDIR',
  'USER',
  'SHELL',
] as const

/** Store names the built-in server needs when a worker HOME is run-scoped. */
export const MCP_UPSTREAM_STORE_ENV = [
  'BOTTEGA_ORCHESTRATOR_DB',
  'BOTTEGA_HUB_DB',
  STATE_HOME_ENV,
  'XDG_STATE_HOME',
] as const

/** Give an upstream only its declared environment and required inherited variables. */
export function mcpUpstreamEnvironment(
  environment: Record<string, string | undefined>,
  declared: Record<string, string> | undefined,
  builtInPlatformServer = false,
): Record<string, string> {
  const names: readonly string[] = builtInPlatformServer
    ? [...MCP_UPSTREAM_INHERITED_ENV, ...MCP_UPSTREAM_STORE_ENV]
    : MCP_UPSTREAM_INHERITED_ENV
  const inherited = Object.fromEntries(
    names.flatMap((name) => (environment[name] === undefined ? [] : [[name, environment[name]!]])),
  )
  return { ...inherited, ...declared }
}

/** Resolve and validate a run tree while refusing the registered main checkout. */
export function runTreePath(runTree: string, mainCheckout: string): string {
  const tree = resolve(runTree)
  const main = resolve(mainCheckout)
  if (tree === main)
    throw new Error(`run tree ${JSON.stringify(tree)} is the registered main checkout`)
  try {
    if (!statSync(tree).isDirectory()) throw new Error('not a directory')
  } catch {
    throw new Error(`run tree ${JSON.stringify(tree)} is not an existing directory`)
  }
  try {
    if (realpathSync(tree) === realpathSync(main)) {
      throw new Error(`run tree ${JSON.stringify(tree)} is the registered main checkout`)
    }
  } catch (error) {
    if (String((error as Error)?.message ?? error).includes('registered main checkout')) throw error
  }
  return tree
}
