// concern: confined MCP relay CLI adapter
import type { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'

/** Register the credential-free client used only inside a confined run. */
export function registerMcpRelayCommand(program: Command): void {
  program
    .command('mcp-relay <server>', { hidden: true })
    .description('connect a confined worker to its host project MCP server')
    .allowExcessArguments(false)
    .addHelpText(
      'after',
      `\nBOTTEGA_MCP_RELAY_URL and BOTTEGA_RUN_TOKEN are required; re-dispatch the run from current main if either is absent or the authenticated relay closes. Example: ${PLATFORM_SLUG} mcp relay stopal`,
    )
    .action(async (server: string) => (await import('../mcp/mcp-relay.ts')).connectMcpRelay(server))
}
