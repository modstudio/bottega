// concern: mcp-config-reader
/** Adapts hub's hosted config selection to the shared MCP resolver's config-read port. */

import {
  type ConfigProject,
  type ConfigStoreReadDeps,
  ConfigValueMissingError,
  type ConfigValueOpener,
  openSelectedConfigValue,
  selectConfigValue,
} from '../../shared/config-store-read.ts'
import type { McpConfigRead } from '../../shared/mcp-server-resolver.ts'

export function hubMcpConfigReader(
  deps: ConfigStoreReadDeps,
  project: ConfigProject,
  open: ConfigValueOpener,
): McpConfigRead {
  return async (path) => {
    try {
      const selected = await selectConfigValue(deps, path, project)
      return await openSelectedConfigValue(selected, open)
    } catch (error) {
      if (error instanceof ConfigValueMissingError) return undefined
      throw error
    }
  }
}
