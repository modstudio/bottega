// concern: settings-machine-hosted-mcp
/** Reads hosted MCP declarations and falls back to the machine register without owning rendering. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { parseMcpServerDeclarations } from '../../../shared/mcp-server-resolver.ts'
import type { RecordProject } from '../../../shared/record-project-contract.ts'
import { parseRecordSpaceMemberships } from '../../../shared/record-space-membership.ts'
import type { RecordApiClient } from '../record/record-api-client.ts'
import { recordApiClient } from '../record/record-api-client.ts'
import { readHostedProjects } from '../record/record-cache-projects.ts'
import type { RecordWriteDecision } from '../record/record-write-decision.ts'
import {
  type DeclaredMcpOwner,
  type DeclaredMcpOwnerInput,
  type SelectedDeclaredMcpServers,
  declaredMcpOwnerPolicy,
  selectMachineDeclaredMcpServers,
} from './settings-machine-declared-mcp.ts'

type JsonObject = Record<string, unknown>

function object(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : {}
}

/** Validate hosted project declarations at the record-client edge. */
function declaredMcpOwnersOfHosted(projects: readonly RecordProject[]): DeclaredMcpOwner[] {
  return projects.flatMap((project) => {
    if (project.retiredAt !== null) return []
    const mcp = object(object(project.settings).mcp)
    return [
      {
        recordId: project.id,
        spaceId: project.spaceId,
        name: project.name,
        policy: declaredMcpOwnerPolicy(project.settings),
        declarations: mcp.servers === undefined ? [] : parseMcpServerDeclarations(mcp.servers),
      },
    ]
  })
}

export async function readHostedDeclaredMcpOwners(
  client: Pick<RecordApiClient, 'whoami' | 'listProjects'> = recordApiClient(),
): Promise<DeclaredMcpOwner[]> {
  const memberships = parseRecordSpaceMemberships((await client.whoami()).memberships)
  return declaredMcpOwnersOfHosted(
    await readHostedProjects(
      memberships.map(({ spaceId }) => spaceId),
      client,
    ),
  )
}

export async function readMachineDeclaredMcpSelection(
  local: readonly DeclaredMcpOwnerInput[],
  authority: RecordWriteDecision,
  readHosted: () => Promise<DeclaredMcpOwner[]> = readHostedDeclaredMcpOwners,
): Promise<{ selection: SelectedDeclaredMcpServers; hostedReadFailure: string | null }> {
  if (authority.verdict === 'local-authoritative') {
    return { selection: selectMachineDeclaredMcpServers(local, []), hostedReadFailure: null }
  }
  if (authority.verdict === 'refused') {
    return {
      selection: selectMachineDeclaredMcpServers(local, []),
      hostedReadFailure: `hosted read refused (${authority.refusal}); kept local register placement`,
    }
  }
  try {
    return {
      selection: selectMachineDeclaredMcpServers(local, await readHosted()),
      hostedReadFailure: null,
    }
  } catch (error) {
    return {
      selection: selectMachineDeclaredMcpServers(local, []),
      hostedReadFailure: `hosted read failed (${error instanceof Error ? error.message : String(error)}); kept local register placement; run \`${PLATFORM_SLUG} record sign-in --email <email>\`, then \`${PLATFORM_SLUG} machine settings apply\``,
    }
  }
}
