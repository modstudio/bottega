/** Import allowlists for hub MCP modules, split from the hub manifest to respect its ceiling. */
export const hubMcpServerRuntimeAllowed = [
  '../../shared/brand.ts',
  '../../shared/config-client.ts',
  '../../shared/config-store-read.ts',
  '../../shared/mcp-server-resolver.ts',
  '../../shared/record-session.ts',
  './mcp-config-reader.ts',
  './projects.ts',
]
