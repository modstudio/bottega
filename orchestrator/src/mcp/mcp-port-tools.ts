// concern: docs MCP port adapters
import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { requestedSpace } from '../../../shared/command-space.ts'
import {
  readCommandDoctrine,
  retireCommandDoctrine,
} from '../porting/port-doctrine-command-space.ts'
import {
  addDoctrineRule,
  addSkip,
  baselineForPair,
  ledgerRef,
  listLedgerRefs,
  listSkips,
  pairByProjects,
  removeLedgerRef,
  resolveLedgerRef,
  retireDoctrineRule,
  setBaselineForProjects,
  setLedgerRef,
} from '../porting/porting.ts'
import type { Project } from '../project/projects.ts'
import {
  checkCommandProjectSpace,
  commandSpaceProjects,
  explicitCommandSpace,
} from '../record/record-command-space.ts'
import type { HubTaskLookup } from '../workflow/workflow-task-reference.ts'

const text = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
})

type ResolveProject = (name: string) => Project

async function checkedPortProjectId(project: string, registeredProject: ResolveProject) {
  const target = registeredProject(project)
  await checkCommandProjectSpace(target)
  return target.recordId
}
const portLedgerSources = (
  sources: Array<{ project: string; commits: string[]; paths: string[]; note: string }>,
  registeredProject: ResolveProject,
) =>
  sources.map((source) => ({
    source_project_record_id: registeredProject(source.project).recordId,
    commits: source.commits,
    paths: source.paths,
    note: source.note,
  }))
async function registeredPair(source: string, target: string, registeredProject: ResolveProject) {
  const sourceProject = registeredProject(source)
  const targetProject = registeredProject(target)
  await checkCommandProjectSpace(targetProject)
  if (sourceProject.recordId === targetProject.recordId) {
    throw new Error('a port source and target must be different projects')
  }
  const pair = pairByProjects(sourceProject.recordId, targetProject.recordId) ?? null
  return { sourceProject, targetProject, pair }
}

async function setNamedPortBaseline(
  source: string,
  target: string,
  commit: string | null,
  registeredProject: ResolveProject,
) {
  const { sourceProject, targetProject } = await registeredPair(source, target, registeredProject)
  return setBaselineForProjects(sourceProject.recordId, targetProject.recordId, commit)
}

const ledgerSourceSchema = z.object({
  project: z.string().describe('Registered source project name.'),
  commits: z.array(z.string()),
  paths: z.array(z.string()),
  note: z.string(),
})

function registerPortPairTools(server: McpServer, registeredProject: ResolveProject): void {
  server.registerTool(
    'inspect_port_baseline',
    {
      description: 'Inspect scan progress for one registered source-to-target project pair.',
      inputSchema: z.object({ source: z.string(), target: z.string() }),
    },
    async ({ source, target }) => {
      const { pair } = await registeredPair(source, target, registeredProject)
      return text(pair ? { pair, baseline: baselineForPair(pair.record_id) } : null)
    },
  )

  server.registerTool(
    'set_port_baseline',
    {
      description: 'Set or clear scan progress for one registered source-to-target project pair.',
      inputSchema: z.object({
        source: z.string(),
        target: z.string(),
        source_commit: z.string().nullable(),
      }),
    },
    async ({ source, target, source_commit }) =>
      text(await setNamedPortBaseline(source, target, source_commit, registeredProject)),
  )

  server.registerTool(
    'list_port_skips',
    {
      description: 'List declined candidates and reasons for a registered project pair.',
      inputSchema: z.object({ source: z.string(), target: z.string() }),
    },
    async ({ source, target }) => {
      const { pair } = await registeredPair(source, target, registeredProject)
      return text(pair ? listSkips(pair.record_id) : [])
    },
  )

  server.registerTool(
    'record_port_skip',
    {
      description: 'Record a declined candidate and its reason for an existing project pair.',
      inputSchema: z.object({
        source: z.string(),
        target: z.string(),
        candidate: z.string(),
        reason: z.string(),
      }),
    },
    async ({ source, target, candidate, reason }) => {
      const { pair } = await registeredPair(source, target, registeredProject)
      if (!pair)
        throw new Error(`no port pair from "${source}" to "${target}"; set its baseline first`)
      return text(await addSkip(pair.record_id, candidate, reason))
    },
  )
}

function registerPortLedgerTools(
  server: McpServer,
  registeredProject: ResolveProject,
  hubTaskLookup?: HubTaskLookup,
): void {
  server.registerTool(
    'list_port_ledger_refs',
    {
      description: 'List unresolved port ledger refs; include resolved refs only when requested.',
      inputSchema: z.object({ include_resolved: z.boolean().optional() }),
    },
    async ({ include_resolved }) =>
      text(listLedgerRefs(include_resolved ?? false, await commandSpaceProjects())),
  )

  server.registerTool(
    'get_port_ledger_ref',
    {
      description: 'Look up the source provenance recorded for a target task key.',
      inputSchema: z.object({ project: z.string(), task_key: z.string() }),
    },
    async ({ project, task_key }) =>
      text(ledgerRef(await checkedPortProjectId(project, registeredProject), task_key)),
  )

  server.registerTool(
    'set_port_ledger_ref',
    {
      description: 'Record source projects, commits, paths, and notes for a staged target task.',
      inputSchema: z.object({
        task_key: z.string(),
        project: z.string(),
        note: z.string(),
        sources: z.array(ledgerSourceSchema).min(1),
      }),
    },
    async ({ project, task_key, note, sources }) =>
      text(
        await setLedgerRef(
          {
            taskKey: task_key,
            targetProjectId: await checkedPortProjectId(project, registeredProject),
            note,
            sources: portLedgerSources(sources, registeredProject),
          },
          hubTaskLookup,
        ),
      ),
  )

  server.registerTool(
    'resolve_port_ledger_ref',
    {
      description: 'Mark a staged target task resolved while preserving its source provenance.',
      inputSchema: z.object({ project: z.string(), task_key: z.string() }),
    },
    async ({ project, task_key }) => {
      const ref = await resolveLedgerRef(
        await checkedPortProjectId(project, registeredProject),
        task_key,
      )
      if (!ref) throw new Error(`no port ledger ref for task "${project}:${task_key}"`)
      return text(ref)
    },
  )

  server.registerTool(
    'delete_erroneous_port_ledger_ref',
    {
      description:
        'Correction only: permanently delete a port ledger ref that was recorded in error.',
      inputSchema: z.object({ project: z.string(), task_key: z.string() }),
    },
    async ({ project, task_key }) =>
      text({
        removed: await removeLedgerRef(
          await checkedPortProjectId(project, registeredProject),
          task_key,
        ),
      }),
  )
}

function registerDoctrineTools(server: McpServer): void {
  server.registerTool(
    'list_port_doctrine',
    {
      description:
        'List active doctrine rules; include retired stable numbers only when requested.',
      inputSchema: z.object({ include_retired: z.boolean().optional() }),
    },
    async ({ include_retired }) => text(await readCommandDoctrine(include_retired ?? false)),
  )

  server.registerTool(
    'add_port_doctrine_rule',
    {
      description: 'Add a numbered porting doctrine rule. Retired numbers cannot be reused.',
      inputSchema: z.object({
        number: z.number().int().positive(),
        title: z.string(),
        body: z.string(),
      }),
    },
    async ({ number, title, body }) =>
      text(await addDoctrineRule(number, title, body, (await explicitCommandSpace())?.spaceId)),
  )

  server.registerTool(
    'retire_port_doctrine_rule',
    {
      description: 'Retire a doctrine rule without freeing its stable number.',
      inputSchema: z.object({ number: z.number().int().positive() }),
    },
    async ({ number }) =>
      text({
        retired:
          requestedSpace() === undefined
            ? await retireDoctrineRule(number)
            : await retireCommandDoctrine(number),
      }),
  )
}

export function registerPortTools(
  server: McpServer,
  registeredProject: ResolveProject,
  hubTaskLookup?: HubTaskLookup,
) {
  registerPortPairTools(server, registeredProject)
  registerPortLedgerTools(server, registeredProject, hubTaskLookup)
  registerDoctrineTools(server)
}
