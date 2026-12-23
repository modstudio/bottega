// concern: record-projects
/** Owns tenant-bound hosted project reads and writes. Must not know local cache, CLI, or HTTP. */

import type { SQL } from 'bun'
import {
  HOSTED_COMMENT_TABLE,
  HOSTED_DOCUMENT_TABLE,
  HOSTED_INTERVAL_TABLE,
  HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE,
  HOSTED_STATUS_EVENT_TABLE,
} from '../../../shared/hosted-hub-tables.ts'
import { maskHostedTableWrite } from '../../../shared/hosted-secret-mask.ts'
import { bindJsonb } from '../../../shared/record/jsonb-sql.ts'
import { bindTenant, type TenantPrincipal } from '../../../shared/record/tenant.ts'
import type { RecordProject } from '../../../shared/record-project-contract.ts'
import { recordDate } from '../../../shared/record-timestamp.ts'
import { repositoryVisibility } from '../../../shared/repository-visibility.ts'
import type { ProjectListCursor } from './record-cursor.ts'
import { recordPool } from './record-pool.ts'
import {
  type HostedProjectColumns,
  hostedProjectColumns,
  hostedProjectSettings,
} from './record-project-columns.ts'

export type RecordProjectUpsertInput = {
  id: string
  name: string
  path: string
  stack: string | null
  canon: boolean
  settings: Record<string, unknown>
  retiredAt: string | null
  expectedRevision?: number | null
}

export class RecordProjectError extends Error {
  status: 400 | 404 | 409
  constructor(message: string, status: 400 | 404 | 409 = 400) {
    super(message)
    this.status = status
  }
}

export class RecordProjectRevisionConflictError extends RecordProjectError {
  readonly currentRevision: string

  constructor(condition: string, currentRevision: string) {
    super(condition, 409)
    this.currentRevision = currentRevision
  }
}

type Tenant = { url: string } & TenantPrincipal

async function tenant<T>(input: Tenant, read: (tx: SQL) => Promise<T>): Promise<T> {
  return recordPool(input.url).begin(async (tx) => {
    await bindTenant(tx, input)
    return read(tx)
  })
}

async function renameHostedDocSubjects(
  tx: SQL,
  spaceId: string,
  projectId: string,
  from: string,
  to: string,
): Promise<void> {
  const docRename = maskHostedTableWrite('doc', { subject: to })
  const revisionRename = maskHostedTableWrite('doc_revision', { subject: to })
  await tx`
    UPDATE doc SET subject=${docRename.subject}, updated_at=now()
    WHERE space_id=${spaceId}::uuid AND subject=${from}
      AND project_id=${projectId}::uuid
  `
  await tx`
    UPDATE doc_revision SET subject=${revisionRename.subject}
    WHERE space_id=${spaceId}::uuid AND subject=${from}
      AND project_id=${projectId}::uuid
  `
}

const HUB_PROJECT_NAME_TABLES = [
  'hub_task',
  HOSTED_COMMENT_TABLE,
  HOSTED_DOCUMENT_TABLE,
  HOSTED_STATUS_EVENT_TABLE,
  'hub_note',
  HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE,
  'hub_report_subscription',
  'hub_report_subscription_project',
  HOSTED_INTERVAL_TABLE,
] as const

async function renameHostedHubProjectNames(
  tx: SQL,
  input: { spaceId: string; projectId: string; from: string; to: string },
): Promise<void> {
  const taskRename = maskHostedTableWrite('hub_task', { project: input.to })
  const noteRename = maskHostedTableWrite('hub_note', { project: input.to })
  for (const table of HUB_PROJECT_NAME_TABLES) {
    await tx`UPDATE ${tx.unsafe(table)} SET project_name=${input.to}
      WHERE project_id=${input.projectId}::uuid`
  }
  await tx`
    UPDATE hub_task SET project=${taskRename.project}
    WHERE project_id=${input.projectId}::uuid
  `
  await tx`
    UPDATE hub_note SET project=${noteRename.project}
    WHERE project_id=${input.projectId}::uuid
  `
}

function postgresTextArray(sql: Pick<SQL, 'array'>, value: string[] | null) {
  if (value === null) return null
  return sql.array(value, 'text')
}

export async function upsertHostedProjectRow(
  tx: SQL,
  input: {
    spaceId: string
    name: string
    path: string
    stack: string | null
    canon: boolean
    retiredAt: string | null
    columns: HostedProjectColumns
    id: string
    expectedRevision?: number | null
  },
): Promise<{ id: string; revision: number }> {
  const id = input.id
  const columns = input.columns
  const expectedRevision = input.expectedRevision ?? null
  const rows = await tx`
    INSERT INTO project (
      id, space_id, name, key_prefixes, checkout_path, stack, canon, managed_context, agent_keys,
      visibility, repository, landing_branch, production_branch, gate, worker_check, gate_input, gate_tooling, focused_tests, require_clean_main, color,
      color_dark, env_prefix, mcp_server, worker_mcp_servers, secret_paths,
      mcp_probe_tool, mcp_reader_tools, mcp_writer_tools, mcp_servers, docs, reference, signals, review, test_substance, mechanical_checks, release, states, tracker, worktree, steps, screen_users, retired_at, created_at
    ) VALUES (
      ${id}::uuid, ${input.spaceId}::uuid, ${input.name}, ${tx.array(columns.keyPrefixes, 'text')},
      ${input.path}, ${input.stack}, ${input.canon}, ${columns.managedContext},
      ${bindJsonb(tx, columns.agentKeys)},
      ${columns.visibility}, ${columns.repository}, ${columns.landingBranch}, ${columns.productionBranch}, ${columns.gate}, ${columns.workerCheck}, ${columns.gateInput},
      ${bindJsonb(tx, columns.gateTooling)},
      ${bindJsonb(tx, columns.focusedTests)},
      ${columns.requireCleanMain}, ${columns.color}, ${columns.colorDark}, ${columns.envPrefix},
      ${columns.mcpServer}, ${postgresTextArray(tx, columns.workerMcpServers)},
      ${postgresTextArray(tx, columns.secretPaths)}, ${columns.mcpProbeTool},
      ${bindJsonb(tx, columns.mcpReaderTools)},
      ${bindJsonb(tx, columns.mcpWriterTools)},
      ${bindJsonb(tx, columns.mcpServers)},
      ${bindJsonb(tx, columns.docs)},
      ${bindJsonb(tx, columns.reference)},
      ${bindJsonb(tx, columns.signals)},
      ${bindJsonb(tx, columns.review)},
      ${bindJsonb(tx, columns.testSubstance)},
      ${bindJsonb(tx, columns.mechanicalChecks)},
      ${bindJsonb(tx, columns.release)},
      ${bindJsonb(tx, columns.states)},
      ${bindJsonb(tx, columns.tracker)},
      ${bindJsonb(tx, columns.worktree)},
      ${bindJsonb(tx, columns.steps)},
      ${bindJsonb(tx, columns.screenUsers)},
      ${input.retiredAt},
      now()
    )
    ON CONFLICT (id) DO UPDATE SET
      name = EXCLUDED.name,
      key_prefixes = EXCLUDED.key_prefixes,
      checkout_path = EXCLUDED.checkout_path,
      stack = EXCLUDED.stack,
      canon = EXCLUDED.canon,
      managed_context = EXCLUDED.managed_context,
      agent_keys = EXCLUDED.agent_keys,
      visibility = EXCLUDED.visibility,
      repository = COALESCE(EXCLUDED.repository, project.repository),
      landing_branch = EXCLUDED.landing_branch,
      production_branch = EXCLUDED.production_branch,
      gate = EXCLUDED.gate,
      worker_check = EXCLUDED.worker_check,
      gate_input = EXCLUDED.gate_input,
      gate_tooling = EXCLUDED.gate_tooling,
      focused_tests = EXCLUDED.focused_tests,
      require_clean_main = EXCLUDED.require_clean_main,
      color = EXCLUDED.color,
      color_dark = EXCLUDED.color_dark,
      env_prefix = EXCLUDED.env_prefix,
      mcp_server = EXCLUDED.mcp_server,
      worker_mcp_servers = EXCLUDED.worker_mcp_servers,
      secret_paths = EXCLUDED.secret_paths,
      mcp_probe_tool = EXCLUDED.mcp_probe_tool,
      mcp_reader_tools = EXCLUDED.mcp_reader_tools,
      mcp_writer_tools = EXCLUDED.mcp_writer_tools,
      mcp_servers = EXCLUDED.mcp_servers,
      docs = EXCLUDED.docs,
      reference = EXCLUDED.reference,
      signals = EXCLUDED.signals,
      review = EXCLUDED.review,
      test_substance = EXCLUDED.test_substance,
      mechanical_checks = EXCLUDED.mechanical_checks,
      release = EXCLUDED.release,
      states = EXCLUDED.states,
      tracker = EXCLUDED.tracker,
      worktree = EXCLUDED.worktree,
      steps = EXCLUDED.steps,
      screen_users = EXCLUDED.screen_users,
      retired_at = EXCLUDED.retired_at
    WHERE ${expectedRevision}::bigint IS NULL
       OR project.revision = ${expectedRevision}::bigint
    RETURNING id, revision
  `
  if (!rows.length) {
    const current = await tx`SELECT revision FROM project WHERE id=${id}::uuid`
    const revision = Number(current[0]?.revision)
    const condition = `project ${id} changed since revision ${input.expectedRevision}; now ${revision}.`
    throw new RecordProjectRevisionConflictError(condition, String(revision))
  }
  return { id: String(rows[0]!.id), revision: Number(rows[0]!.revision) }
}

export function mapRecordProjectRow(row: Record<string, unknown>): RecordProject {
  const columns: HostedProjectColumns = {
    agentKeys: row.agent_keys as HostedProjectColumns['agentKeys'],
    visibility: repositoryVisibility(row.visibility),
    repository: row.repository == null ? null : String(row.repository),
    keyPrefixes: row.key_prefixes as string[],
    managedContext: row.managed_context === true,
    landingBranch: row.landing_branch == null ? null : String(row.landing_branch),
    productionBranch: row.production_branch == null ? null : String(row.production_branch),
    gate: row.gate == null ? null : String(row.gate),
    workerCheck: row.worker_check == null ? null : String(row.worker_check),
    gateInput: row.gate_input == null ? null : String(row.gate_input),
    gateTooling: row.gate_tooling as HostedProjectColumns['gateTooling'],
    focusedTests: row.focused_tests as HostedProjectColumns['focusedTests'],
    requireCleanMain: row.require_clean_main !== false,
    color: row.color == null ? null : String(row.color),
    colorDark: row.color_dark == null ? null : String(row.color_dark),
    envPrefix: row.env_prefix == null ? null : String(row.env_prefix),
    mcpServer: row.mcp_server == null ? null : String(row.mcp_server),
    workerMcpServers: row.worker_mcp_servers as string[] | null,
    secretPaths: row.secret_paths as string[] | null,
    mcpProbeTool: row.mcp_probe_tool == null ? null : String(row.mcp_probe_tool),
    mcpReaderTools: row.mcp_reader_tools as HostedProjectColumns['mcpReaderTools'],
    mcpWriterTools: row.mcp_writer_tools as HostedProjectColumns['mcpWriterTools'],
    mcpServers: row.mcp_servers as HostedProjectColumns['mcpServers'],
    docs: row.docs as HostedProjectColumns['docs'],
    reference: row.reference as HostedProjectColumns['reference'],
    signals: row.signals as HostedProjectColumns['signals'],
    review: row.review as HostedProjectColumns['review'],
    testSubstance: row.test_substance as HostedProjectColumns['testSubstance'],
    mechanicalChecks: row.mechanical_checks as HostedProjectColumns['mechanicalChecks'],
    release: row.release as HostedProjectColumns['release'],
    states: row.states as HostedProjectColumns['states'],
    tracker: row.tracker as HostedProjectColumns['tracker'],
    worktree: row.worktree as HostedProjectColumns['worktree'],
    steps: (row.steps ?? null) as HostedProjectColumns['steps'],
    screenUsers: (row.screen_users ?? null) as HostedProjectColumns['screenUsers'],
  }
  return {
    id: String(row.id),
    spaceId: String(row.space_id),
    spaceName: String(row.space_name),
    name: String(row.name),
    keyPrefixes: columns.keyPrefixes,
    stack: row.stack == null ? null : String(row.stack),
    managedContext: columns.managedContext,
    repository: columns.repository,
    landingBranch: columns.landingBranch,
    color: columns.color,
    colorDark: columns.colorDark,
    revision: Number(row.revision),
    retiredAt: row.retired_at == null ? null : recordDate(row.retired_at).toISOString(),
    canon: row.canon === true,
    settings: hostedProjectSettings(columns),
  }
}

export async function recordProjectRows(
  tx: SQL,
  ids: readonly string[] | null,
): Promise<Record<string, unknown>[]> {
  const from = 'SELECT p.*,s.name AS space_name FROM project p JOIN space s ON s.id=p.space_id'
  return ids === null
    ? (tx.unsafe(`${from} ORDER BY s.name,p.name`) as Promise<Record<string, unknown>[]>)
    : (tx.unsafe(
        `${from} WHERE p.id=ANY(string_to_array($1, ',')::uuid[]) ORDER BY s.name,p.name`,
        [ids.join(',')],
      ) as Promise<Record<string, unknown>[]>)
}

export async function listRecordProjects(
  input: { url: string } & TenantPrincipal & { limit: number; after: ProjectListCursor | null },
): Promise<RecordProject[]> {
  return tenant(input, async (tx) => {
    const rows = await tx`
      SELECT p.*, s.name AS space_name
      FROM project p JOIN space s ON s.id=p.space_id
      WHERE p.space_id=${input.spaceId}::uuid
        AND (${input.after?.name ?? null}::text IS NULL OR (p.space_id, p.name) >
          (${input.after?.spaceId ?? input.spaceId}::uuid, ${input.after?.name ?? ''}))
      ORDER BY p.space_id, p.name
      LIMIT ${input.limit + 1}
    `
    return rows.map(mapRecordProjectRow)
  })
}

export async function upsertRecordProject(
  input: Tenant & RecordProjectUpsertInput,
): Promise<{ id: string; name: string; revision: number }> {
  try {
    return await tenant(input, async (tx) => {
      const nextName = input.name
      const currentRows = await tx`
      SELECT id, name FROM project
      WHERE id=${input.id}::uuid
    `
      const currentName = currentRows[0]?.name == null ? null : String(currentRows[0].name)
      let columns: HostedProjectColumns
      try {
        columns = hostedProjectColumns(input.settings, nextName)
      } catch (error) {
        throw new RecordProjectError(error instanceof Error ? error.message : String(error), 400)
      }
      const written = await upsertHostedProjectRow(tx, {
        spaceId: input.spaceId,
        id: input.id,
        name: nextName,
        path: input.path,
        stack: input.stack,
        canon: input.canon,
        retiredAt: input.retiredAt,
        columns,
        expectedRevision: input.expectedRevision,
      })
      if (currentName !== null && currentName !== nextName) {
        await renameHostedHubProjectNames(tx, {
          spaceId: input.spaceId,
          projectId: input.id,
          from: currentName,
          to: nextName,
        })
        await renameHostedDocSubjects(tx, input.spaceId, input.id, currentName, nextName)
      }
      return { ...written, name: nextName }
    })
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.includes('project_space_name_uq') ||
        error.message.includes('project_space_id_name_unique') ||
        error.message.includes('duplicate key value violates unique constraint'))
    ) {
      throw new RecordProjectError(
        `hosted project name "${input.name}" already exists in the request space`,
        409,
      )
    }
    throw error
  }
}

export async function retireRecordProject(
  input: Tenant & { id: string },
): Promise<{ name: string; revision: number }> {
  return tenant(input, (tx) => retireHostedProjectRow(tx, input))
}

export async function retireHostedProjectRow(
  tx: SQL,
  input: { spaceId: string; id: string },
): Promise<{ name: string; revision: number }> {
  const rows = await tx`
    UPDATE project SET retired_at = now()
    WHERE space_id=${input.spaceId}::uuid AND id=${input.id}::uuid
    RETURNING name, revision
  `
  if (!rows.length) throw new RecordProjectError(`hosted project ${input.id} not found`, 404)
  return { name: String(rows[0]!.name), revision: Number(rows[0]!.revision) }
}
