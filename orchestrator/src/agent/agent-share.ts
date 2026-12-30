// concern: agent-share
/** Publishes local agent declarations to one explicitly named hosted record space. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { shellQuote } from '../../../shared/shell-quote.ts'
import { type RecordApiClient, recordApiClient } from '../record/record-api-client.ts'
import type { RecordSpaceAgent, RecordSpaceAgentWrite } from '../record/record-space-agents.ts'
import { requireHostedRecord } from '../record/record-write-authority.ts'
import { type AgentRow, agentRowDeclarationWithEnablement, agentRows } from './agent-registry.ts'

export const sharedAgentDeclaration = (row: AgentRow): RecordSpaceAgentWrite =>
  agentRowDeclarationWithEnablement(row)

function localAgent(name: string): AgentRow {
  const row = agentRows().find((candidate) => candidate.name === name)
  if (!row)
    throw new Error(
      `unknown local agent ${JSON.stringify(name)}; run \`${PLATFORM_SLUG} agent list\` to list local agents`,
    )
  return row
}

export async function shareAgent(
  name: string,
  space: string,
  suppliedClient?: RecordApiClient,
): Promise<RecordSpaceAgent> {
  requireHostedRecord(`${PLATFORM_SLUG} agent share`)
  const declaration = sharedAgentDeclaration(localAgent(name))
  const client = suppliedClient ?? recordApiClient()
  return client.upsertSpaceAgent(declaration, { destinationSpaceId: space })
}

export type ShareAllResult = {
  name: string
  declaration?: RecordSpaceAgent
  error?: string
  skipped?: string
}

export async function shareAllAgents(
  space: string,
  suppliedClient?: RecordApiClient,
): Promise<ShareAllResult[]> {
  requireHostedRecord(`${PLATFORM_SLUG} agent share`)
  const client = suppliedClient ?? recordApiClient()
  const target = { destinationSpaceId: space }
  const results: ShareAllResult[] = []
  for (const row of agentRows()) {
    if (row.operated_by === 'self') {
      results.push({
        name: row.name,
        skipped: 'self-operated: its endpoint belongs to this machine',
      })
      continue
    }
    try {
      results.push({
        name: row.name,
        declaration: await client.upsertSpaceAgent(sharedAgentDeclaration(row), target),
      })
    } catch (error) {
      results.push({
        name: row.name,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return results
}

export async function listSharedAgents(
  space: string,
  suppliedClient?: RecordApiClient,
): Promise<RecordSpaceAgent[]> {
  requireHostedRecord(`${PLATFORM_SLUG} agent list`)
  const client = suppliedClient ?? recordApiClient()
  return client.listSpaceAgents({ destinationSpaceId: space })
}

export async function unshareAgent(
  name: string,
  space: string,
  suppliedClient?: RecordApiClient,
  displayedSpace = space,
): Promise<void> {
  requireHostedRecord(`${PLATFORM_SLUG} agent unshare`)
  const client = suppliedClient ?? recordApiClient()
  const result = await client.deleteSpaceAgent(name, { destinationSpaceId: space })
  if (!result.removed)
    throw new Error(
      `agent ${JSON.stringify(name)} is not declared in space ${JSON.stringify(displayedSpace)}; run \`${PLATFORM_SLUG} agent share ${shellQuote(name)} --space ${shellQuote(displayedSpace)}\` to declare it, or the declaration may already be absent`,
    )
}
