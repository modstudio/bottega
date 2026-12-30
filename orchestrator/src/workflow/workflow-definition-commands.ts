/** Reads the selected workflow and step catalogue and presents the existing command shapes. */
import type { Database } from 'bun:sqlite'
import { resolve } from 'node:path'
import { requestedSpace } from '../../../shared/command-space.ts'
import { flagValue } from '../cli/args.ts'
import { db } from '../database/db.ts'
import { type Project, projectAt, projects } from '../project/projects.ts'
import { commandSpaceProjects, explicitCommandSpace } from '../record/record-command-space.ts'
import { readLiveCatalogue } from '../record/record-live-catalogue.ts'
import { resolvedStepCatalogueVersions, showResolvedStepCatalogue } from './step-catalogue.ts'
import { positive } from './workflow-command-arguments.ts'
import type {
  WorkflowCommandOptions,
  WorkflowPresentation,
  WorkflowPrint,
} from './workflow-commands.ts'
import { workflowReadSpaceFor } from './workflow-read-space.ts'
import {
  checkResolvedWorkflowRendering,
  resolvedWorkflowRenderCheckLines,
} from './workflow-render-check-store.ts'
import {
  listResolvedWorkflows,
  resolvedWorkflowVersions,
  showResolvedWorkflow,
} from './workflows.ts'

const inspectionProject = (options: WorkflowCommandOptions): Project | null =>
  projectAt(resolve(options.cwd ?? process.cwd()))

async function readDefinitions<T>(
  options: WorkflowCommandOptions,
  read: (database: Database, project: string | null, spaceId?: string) => T,
): Promise<T> {
  const project = requestedSpace() === undefined ? inspectionProject(options) : null
  const space = await explicitCommandSpace(project)
  return space
    ? readLiveCatalogue('workflow', space, (database, spaceId) => read(database, null, spaceId))
    : read(db(), project?.name ?? null)
}

export function readWorkflowCommandList(options: WorkflowCommandOptions = {}, retired = false) {
  return readDefinitions(options, (database, project, spaceId) =>
    listResolvedWorkflows(spaceId ?? workflowReadSpaceFor(database, project), database, retired),
  )
}

export async function listWorkflowCommand(
  print: WorkflowPrint,
  options: WorkflowCommandOptions = {},
  retired = false,
): Promise<void> {
  const rows = await readWorkflowCommandList(options, retired)
  print(
    rows,
    rows
      .map(
        (row) =>
          `${row.slug}  ${row.title}  production=${row.production_n ?? '-'} draft=${row.draft_n ?? '-'}`,
      )
      .join('\n'),
  )
}

export async function showWorkflowCommand(
  argv: string[],
  print: WorkflowPrint,
  options: WorkflowCommandOptions = {},
): Promise<void> {
  print(
    await readDefinitions(options, (database, project, spaceId) =>
      showResolvedWorkflow(
        argv[2]!,
        positive(flagValue(argv, 'version'), '--version'),
        project,
        database,
        spaceId,
      ),
    ),
  )
}

export async function workflowVersionsCommand(
  argv: string[],
  print: WorkflowPrint,
  options: WorkflowCommandOptions = {},
): Promise<void> {
  print(
    await readDefinitions(options, (database, project, spaceId) =>
      resolvedWorkflowVersions(argv[2]!, project, database, spaceId),
    ),
  )
}

export async function renderCheckCommand(
  json: boolean,
  presentation: WorkflowPresentation,
): Promise<void> {
  const space = await explicitCommandSpace()
  const local = db()
  const selected = await commandSpaceProjects()
  const registered = projects().filter(({ name }) => !selected || selected.has(name))
  const result = space
    ? await readLiveCatalogue('workflow', space, (database, spaceId) =>
        checkResolvedWorkflowRendering(local, registered, { database, spaceId }),
      )
    : await checkResolvedWorkflowRendering(local, registered)
  if (json) presentation.log(JSON.stringify(result))
  else for (const line of resolvedWorkflowRenderCheckLines(result)) presentation.log(line)
  if (
    result.planFailures.length ||
    result.failures.length ||
    result.unresolvedProjects.length ||
    result.resolutionFailures.length
  )
    presentation.setExitCode(1)
}

export async function showCatalogueCommand(
  argv: string[],
  print: WorkflowPrint,
  options: WorkflowCommandOptions = {},
): Promise<void> {
  print(
    await readDefinitions(options, (database, project, spaceId) =>
      showResolvedStepCatalogue(
        project,
        positive(flagValue(argv, 'version'), '--version'),
        database,
        spaceId,
      ),
    ),
  )
}

export async function catalogueVersionsCommand(
  print: WorkflowPrint,
  options: WorkflowCommandOptions = {},
): Promise<void> {
  print(
    await readDefinitions(options, (database, project, spaceId) =>
      resolvedStepCatalogueVersions(project, database, spaceId),
    ),
  )
}
