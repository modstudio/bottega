/** Hub MCP module allowlists, split from the hub manifest to respect its ceiling. */
export const hubMcpModuleSpecs = [
  {
    file: 'hub/src/mcp-config-reader.ts',
    allowed: ['../../shared/config-store-read.ts', '../../shared/mcp-server-resolver.ts'],
  },
  {
    file: 'hub/src/mcp-server-runtime.ts',
    allowed: [
      '../../shared/brand.ts',
      '../../shared/config-client.ts',
      '../../shared/config-store-read.ts',
      '../../shared/mcp-server-resolver.ts',
      '../../shared/record-session.ts',
      './mcp-config-reader.ts',
      './projects.ts',
    ],
  },
]
