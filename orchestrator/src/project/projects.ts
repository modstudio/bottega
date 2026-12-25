/**
 * The projects this machine works on, as DATA rather than as code.
 *
 * Everything here used to know four repository names and one person's home
 * directory. `repoOf` matched `/Users/<someone>/Projects/<name>`; the canon
 * list was an array literal; the trackers each had their status vocabulary
 * written into a switch. None of that is wrong for one machine, and all of it
 * makes the tool unusable by anyone else — you cannot adopt a router whose
 * notion of "a project" is somebody else's filesystem.
 *
 * So a project is a row: where it lives, what it is built out of, and how its
 * tracker's vocabulary maps onto the one used here. The code knows the SHAPE of
 * a project and none of the instances.
 *
 * THE STACK IS THE INTERESTING COLUMN, and it is why this is not merely
 * tidying. Agents are not uniformly good: one may be strong on PHP and weak on
 * a Vue component, and a router keyed only on job type averages those together
 * and reports a number that is true of neither. Keying on stack lets the
 * difference show — and stack rather than project because two Laravel apps
 * share evidence where two arbitrary repos do not. Here that is immediate:
 * two Laravel apps are the same stack, so a verdict from one is real
 * evidence about the other.
 */

import type { Database } from 'bun:sqlite'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type GitProbeRunner,
  gitAt,
  gitToplevel,
  inspectCheckout,
  resolvedPathsEqual,
  runGitProbe,
  type SequenceKind,
  type SequenceState,
} from '../../../shared/git.ts'
import { githubRepository } from '../../../shared/github-repository.ts'
import { checkoutIsUnderProject } from '../../../shared/project-path.ts'
import { declaredTrunk } from '../../../shared/project-trunk.ts'
import { parseRecordSpaceMemberships } from '../../../shared/record-space-membership.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { releaseTagVersion } from '../../../shared/release-tag.ts'
import { db, nowIso, writableDb } from '../database/db.ts'
import {
  DEFAULT_LOCAL_PROJECT_NAME,
  storeProjectRecordRevision,
  writeProjectRegisterRow,
} from '../database/project-register-store.ts'
import { loadTrackedRecipe, recipePointerErrors } from '../recipe/recipe-loader.ts'
import { recordApiClient } from '../record/record-api-client.ts'
import { RecordProjectSpaceConflictError } from '../record/record-project-space-contract.ts'
import { shellQuote } from '../resources/git-locks.ts'
import { classifyRunIdentifier, resolveRunIdentifier } from '../run/run-identifier.ts'
import { autonomySettingsForStorage } from '../workflow/autonomy.ts'
import {
  DEFAULT_PROJECT_CONFIG_PATH,
  resolvedProjectWorktreeLifecycle,
} from '../worktree/worktree-lifecycle.ts'
import { validateReadonlyProvision } from '../worktree/worktree-provision.ts'
import {
  CREATE_VARS,
  createHasPlaceholder,
  placeholders,
  validateCreate,
} from '../worktree/worktree-template.ts'
import { isCommitShapedBranch } from './branch-name.ts'
import { returnMainCheckoutToTrunkCommand } from './main-checkout-invariant.ts'
import { projectAgentKeyProblems } from './project-agent-keys.ts'
import { focusedTestsProblems } from './project-focused-tests.ts'
import {
  requireHostedProjectPush,
  retireProjectInHostedRecord,
  writeProjectToHostedRecord,
} from './project-hosted-write.ts'
import { type SettingsObjectMode, validateProjectInjectionSettings } from './project-injection.ts'
import { localProjectPurgeRefusals, purgeLocalOrchestratorProject } from './project-purge-local.ts'
import { projectPushRefusalMessage } from './project-push-refusal.ts'
import {
  type Project,
  projectByName,
  projectByRecordId,
  projectRowByName,
  projects,
} from './project-read.ts'
import {
  PROJECT_REFERENCE_REPORT,
  type ProjectReferenceCounts,
  projectReferenceCounts,
} from './project-reference-counts.ts'
import { recordedProjectRepository } from './project-repository-decision.ts'
import type {
  MainStackConsumer,
  ProjectSettings,
  StoredProjectSettings,
  WorktreeTool,
} from './project-settings.ts'
import {
  autonomyProblems,
  canonMirrorKeyProblems,
  gateInputProblems,
  gateToolingProblems,
  invalidOptionalStringArray,
  mainStackProblems,
  managedContextProblems,
  mcpSettingsProblems,
  projectChecksProblems,
  projectNotesProblems,
  projectSearchProblems,
  projectSpaceProblems,
  retiredReadonlyDockerProblems,
  reviewLensProblems,
  sweepHonorsHeldProblems,
  treeRunScriptProblems,
  visibilityProblems,
} from './project-settings-refusals.ts'
import {
  assertForgeVisibility,
  type ForgeVisibilityLookup,
  githubForgeVisibilityLookup,
} from './project-visibility.ts'
import { MAIN_CHECKOUT_WORKTREE_RELATIVE_SEGMENTS } from './worktree-directory.ts'

export { projectsIncludingRetired } from './project-read.ts'
export { treeRunScriptProblems } from './project-settings-refusals.ts'
export type { ResolvedWorktreeTool } from './project-worktree-resolution.ts'
export { projectLifecycleForm, resolvedWorktreeTool } from './project-worktree-resolution.ts'
export type { MainStackConsumer, Project, ProjectSettings, WorktreeTool }
export { projectByName, projectByRecordId, projectRowByName, projects }

export type WorkerGrantedDeclaredServer = {
  owner: string
  declaration: NonNullable<NonNullable<Project['settings']['mcp']>['servers']>[number]
}

/** Select declared servers the run project's placement and worker allowlist grant. */
export function workerGrantedDeclaredServers(
  project: Project,
  register: readonly Project[],
): WorkerGrantedDeclaredServer[] {
  if (!project.settings.mcp?.servers?.length && project.name !== PLATFORM_SLUG) return []
  const allowed = project.settings.workerMcpServers
  const primary = project.settings.mcpServer ?? project.name
  return register.flatMap((owner) =>
    (owner.settings.mcp?.servers ?? []).flatMap((server) => {
      const placed =
        project.name === PLATFORM_SLUG || owner.name === project.name || server.sessions === 'all'
      const enabled = !allowed || allowed.includes(server.name) || server.name === primary
      return placed && enabled ? [{ owner: owner.name, declaration: server }] : []
    }),
  )
}

/** Recorded and resolved roots of every registered checkout. */
export function registeredCheckoutRoots(database: Database = db()): string[] {
  return [
    ...new Set(
      projects(undefined, database).flatMap((project) => {
        try {
          return [project.path, realpathSync(project.path)]
        } catch {
          return [project.path]
        }
      }),
    ),
  ]
}

/** The sole registered project declaring the task key's prefix, when there is one. */
export function taskKeyPrefix(key: string): string | null {
  return /^([A-Z][A-Z0-9]*)-/.exec(key)?.[1] ?? null
}

export function projectForTaskKey(key: string, registered: readonly Project[]): Project | null {
  const prefix = taskKeyPrefix(key)
  if (!prefix) return null
  const matches = registered.filter((project) => project.settings.keyPrefixes?.includes(prefix))
  return matches.length === 1 ? matches[0]! : null
}

export function resolveBranchRef(value: string): {
  branch: string
  runId: string | null
} {
  if (!classifyRunIdentifier(value)) return { branch: value, runId: null }
  const recordId = resolveRunIdentifier(db(), value)
  const row = db().query('SELECT branch FROM run WHERE record_id=?').get(recordId) as {
    branch: string | null
  } | null
  if (!row) throw new Error(`no run ${value}`)
  if (!row.branch) throw new Error(`run ${value} has no branch and cannot be landed`)
  return { branch: row.branch, runId: recordId }
}

export type ReviewTipRunFact = {
  branch: string | null
  headCommit: string | null
  launchKey: string | null
}

/** Most recent same-task branch whose run tip is the reviewed commit. */
export function reviewBranchForCommit(
  commit: string,
  launchKey: string | null | undefined,
  runsNewestFirst: readonly ReviewTipRunFact[],
): string | null {
  const task = launchKey?.trim().toUpperCase()
  if (!task) return null
  return (
    runsNewestFirst.find(
      (run) =>
        run.branch &&
        !isCommitShapedBranch(run.branch) &&
        run.headCommit === commit &&
        run.launchKey?.trim().toUpperCase() === task,
    )?.branch ?? null
  )
}

/** Adapt recorded same-project run tips into the pure review-target branch decision. */
export function recordedReviewBranch(
  projectRecordId: string,
  commit: string,
  launchKey: string | null | undefined,
  database: Database = db(),
): string | null {
  const task = launchKey?.trim().toUpperCase()
  if (!task) return null
  const facts = database
    .query<ReviewTipRunFact, [string, string, string]>(
      `SELECT branch,head_commit AS headCommit,launch_key AS launchKey FROM run
        WHERE project_record_id=? AND head_commit=? AND branch IS NOT NULL
          AND upper(trim(launch_key))=?
        ORDER BY number DESC`,
    )
    .all(projectRecordId, commit, task)
  return reviewBranchForCommit(commit, launchKey, facts)
}

/** Whether recorded facts prove that an absent tree has run-owned teardown. */
export function absentTreeTeardownPlan(input: {
  recipeSnapshot: string | null
  worktreeSource: 'recipe' | 'git' | 'clone' | 'readonly_recipe' | null | undefined
  resourceTeardown: 'pending' | 'done' | null | undefined
  registeredRemoveCommand: boolean
}): boolean {
  return (
    input.resourceTeardown === 'pending' &&
    (Boolean(input.recipeSnapshot) ||
      (input.worktreeSource === 'recipe' && input.registeredRemoveCommand))
  )
}

export function retiredProjectByName(name: string): Project | null {
  const project = projectRowByName(name)
  return project?.retiredAt ? project : null
}

/** Dispatching into a retired project names the undo, not emptiness. */
export function retiredProjectRefusal(name: string): string {
  return `project ${name} is retired; cleared by: ${PLATFORM_SLUG} project retire ${name} --undo`
}

export function retiredProjectAt(cwd: string, database: Database = db()): Project | null {
  let best: Project | null = null
  for (const p of projects({ retired: true }, database)) {
    if (!isProjectRepository(p)) continue
    if (checkoutIsUnderProject(cwd, p.path)) {
      if (!best || p.path.length > best.path.length) best = p
    }
  }
  return best
}

/**
 * Which project a directory belongs to.
 *
 * LONGEST PATH WINS, which is what makes worktrees work. A worktree lives at
 * `<repo>/.claude/worktrees/orch-123`, so it is inside its project's path and
 * resolves correctly with no special case — and if one project were ever nested
 * inside another, the inner one is the right answer.
 *
 * Returns null for anywhere unregistered rather than guessing from the path
 * shape. Guessing is what the old `/Users/<someone>/Projects/<name>` regex did,
 * and its failure mode was silent: an unrecognized layout produced `null` that
 * read as "no project" rather than as "this tool has never been told about your
 * machine".
 */
export function projectAmong(
  cwd: string,
  candidates: Iterable<Project>,
  isRepository: typeof isProjectRepository = isProjectRepository,
): Project | null {
  const containing = [...candidates]
    .filter((project) => cwd === project.path || cwd.startsWith(`${project.path}/`))
    .sort((left, right) => right.path.length - left.path.length)
  return containing.find(isRepository) ?? null
}

export function projectAt(cwd: string, database: Database = db()): Project | null {
  return projectAmong(cwd, projects(undefined, database))
}

/** Whether a registered project path is a repository that repository consumers may enter. */
export function isProjectRepository(project: Pick<Project, 'path'>): boolean {
  return gitToplevel(project.path) !== null
}

/** Read the remote default branch once for project registration and setup discovery. */
export function readOriginHeadBranch(
  path: string,
  runGit: GitProbeRunner = runGitProbe,
): { branch: string | null; timedOut: boolean; exitCode: number } {
  const result = runGit(path, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
  return {
    branch: result.exitCode === 0 && result.stdout ? result.stdout.replace(/^origin\//, '') : null,
    timedOut: result.timedOut,
    exitCode: result.exitCode,
  }
}

export function projectRepositoryRefusal(project: Pick<Project, 'name' | 'path'>): string | null {
  return isProjectRepository(project)
    ? null
    : `project ${project.name} has no repository: ${project.path} is not a git checkout`
}

export function missingProjectLandingBranchProblem(
  project: Pick<Project, 'name' | 'path' | 'settings'>,
): string | null {
  if (declaredTrunk(project.settings) || !isProjectRepository(project)) return null
  return renderRefusal(
    refusal('project.no-landing-branch', `${project.name} has no landing branch`, {
      kind: 'edit',
      text: `${PLATFORM_SLUG} project set ${project.name} --settings '{"trunk":"<branch>"}'`,
    }),
  )
}

/** The stack a directory's work is in, for routing. */
export function stackAt(cwd: string): string | null {
  return projectAt(cwd)?.stack ?? null
}

export function upsertProject(p: {
  recordId: string
  recordRevision?: number | null
  name: string
  path: string
  stack?: string | null
  canon?: boolean
  settings?: ProjectSettings
}): void {
  const database = writableDb()
  writeProjectRegisterRow(database, {
    ...p,
    settings: projectSettingsForStorage(p.settings),
  })
}

/** Store the hosted identity once on the exact snapshotted row. */
export function storeProjectRecordId(
  name: string,
  recordId: string,
  database: Database = writableDb(),
): void {
  const result = database
    .query('UPDATE project SET record_id=? WHERE name=? AND record_id IS NULL')
    .run(recordId, name)
  if (result.changes > 0) return
  const project = database.query('SELECT name,record_id FROM project WHERE name=?').get(name) as {
    name: string
    record_id: string | null
  } | null
  if (!project) {
    throw new Error(
      `project ${name} was removed while its hosted identity was being stored; inspect \`${PLATFORM_SLUG} project list --json\` and the hosted project before retrying`,
    )
  }
  if (project.record_id !== recordId) {
    throw new Error(
      `project ${project.name} already has hosted identity ${project.record_id}; inspect \`${PLATFORM_SLUG} project list --json\` and the hosted project before retrying`,
    )
  }
}

export function projectSettingsForStorage(
  settings: ProjectSettings | undefined,
): StoredProjectSettings | undefined {
  if (!settings?.autonomy) return settings
  return {
    ...settings,
    autonomy: autonomySettingsForStorage(settings.autonomy),
  }
}

export async function writeHostedProject(
  p: {
    recordId?: string | null
    name: string
    path: string
    stack?: string | null
    canon?: boolean
    settings?: ProjectSettings
    retiredAt?: string | null
    recordRevision: number | null
  },
  destinationSpaceId?: string,
): Promise<{ recordId: string; recordRevision: number | null }> {
  return writeProjectToHostedRecord(
    { ...p, settings: projectSettingsForStorage(p.settings) },
    destinationSpaceId,
  )
}

export async function pushProjects(): Promise<string[]> {
  requireHostedProjectPush()
  const names: string[] = []
  const refusals: RecordProjectSpaceConflictError[] = []
  for (const project of [...projects(), ...projects({ retired: true })]) {
    let written: { recordId: string; recordRevision: number | null }
    try {
      written = await writeHostedProject({
        recordId: project.recordId,
        name: project.name,
        path: project.path,
        stack: project.stack,
        canon: project.canon,
        settings: project.settings,
        retiredAt: project.retiredAt,
        recordRevision: project.recordRevision ?? null,
      })
    } catch (error) {
      if (!(error instanceof RecordProjectSpaceConflictError)) throw error
      refusals.push(error)
      continue
    }
    if (project.recordId !== written.recordId)
      throw new Error(`hosted project identity changed for ${project.name}`)
    storeProjectRecordRevision(db(), project.recordId, written.recordRevision)
    names.push(project.name)
  }
  if (refusals.length) {
    // Slugs only make the summary friendlier; a failed lookup keeps the ids rather than hiding the refusals.
    const memberships = await recordApiClient()
      .whoami()
      .then((identity) => parseRecordSpaceMemberships(identity.memberships))
      .catch(() => [])
    throw new Error(projectPushRefusalMessage(refusals, memberships))
  }
  return names
}

/** Change only the hosted-record destination read by sync. */
export function setProjectRecordSpace(name: string, space: string): void {
  const project = projectByName(name)
  if (!project) throw new Error(`no project "${name}"`)
  const settings = { ...project.settings, space }
  // The row keeps every key it already held; the write only judges the space it was given.
  const malformed = validateStoredProjectSettings(settings, project.path)
  if (malformed.length) throw new Error(malformed.join('\n'))
  writableDb()
  db()
    .query('UPDATE project SET settings=? WHERE record_id=?')
    .run(JSON.stringify(projectSettingsForStorage(settings)), project.recordId)
}

/** Local rename preconditions: existence, a non-empty target, and a free name. */
export function assertProjectRename(currentName: string, nextName: string): { recordId: string } {
  if (!nextName.trim()) throw new Error('project --name must be non-empty')
  const current = projectByName(currentName)
  if (!current) throw new Error(`no project "${currentName}"`)
  if (currentName !== nextName && projectByName(nextName))
    throw new Error(`project "${nextName}" already exists`)
  return { recordId: current.recordId }
}

export type { ProjectReferenceCounts } from './project-reference-counts.ts'

/** Two anchored lines, or null when the row may be deleted. */
export function projectRemovalRefusal(
  name: string,
  counts: ProjectReferenceCounts,
): string[] | null {
  const named = PROJECT_REFERENCE_REPORT.filter(([key]) => counts[key] > 0).map(
    ([key, label]) => `${counts[key]} ${label}(s)`,
  )
  if (!named.length) return null
  return [
    `project ${name} is referenced by ${named.join(', ')}; removing it would blank their project attribution`,
    `cleared by: ${PLATFORM_SLUG} project retire ${name}`,
  ]
}

export async function removeProject(
  name: string,
  options: { includeRetired?: boolean } = {},
): Promise<boolean> {
  writableDb()
  const project = options.includeRetired ? projectRowByName(name) : projectByName(name)
  if (!project) return false
  const counts = await projectReferenceCounts(db(), project.recordId)
  const refusal = projectRemovalRefusal(name, counts)
  if (refusal) {
    const tables = [
      ...new Set(
        PROJECT_REFERENCE_REPORT.filter(([key]) => counts[key] > 0).map(
          ([key, , , explicitTable]) => explicitTable ?? key,
        ),
      ),
    ]
    throw new Error(`${refusal.join('\n')}\nreferencing tables: ${tables.join(', ')}`)
  }
  return db().query('DELETE FROM project WHERE record_id = ?').run(project.recordId).changes > 0
}

export function projectLocalPurgeRefusals(projectRecordId: string): string[] {
  return localProjectPurgeRefusals(db(), projectRecordId)
}

export function purgeLocalProjectRows(projectRecordId: string, projectName: string) {
  return purgeLocalOrchestratorProject(db(), projectRecordId, projectName)
}

export function retireProject(name: string): 'retired' | 'already-retired' {
  writableDb()
  const project = projectRowByName(name)
  if (!project) throw new Error(`no project "${name}"`)
  if (project.retiredAt) return 'already-retired'
  db().query('UPDATE project SET retired_at=? WHERE record_id=?').run(nowIso(), project.recordId)
  return 'retired'
}

export async function retireWrittenProject(name: string): Promise<'retired' | 'already-retired'> {
  const project = projectRowByName(name)
  if (!project) throw new Error(`no project "${name}"`)
  const recordRevision = await retireProjectInHostedRecord(project, project.settings)
  storeProjectRecordRevision(db(), project.recordId, recordRevision)
  return retireProject(name)
}

export function unretireProject(name: string): boolean {
  writableDb()
  const project = projectRowByName(name)
  if (!project) throw new Error(`no project "${name}"`)
  if (!project.retiredAt) return false
  db().query('UPDATE project SET retired_at=NULL WHERE record_id=?').run(project.recordId)
  return true
}

export async function unretireWrittenProject(name: string): Promise<boolean> {
  const project = projectRowByName(name)
  if (!project) throw new Error(`no project "${name}"`)
  const written = await writeHostedProject({
    recordId: project.recordId,
    name: project.name,
    path: project.path,
    stack: project.stack,
    canon: project.canon,
    settings: project.settings,
    retiredAt: null,
    recordRevision: project.recordRevision ?? null,
  })
  storeProjectRecordRevision(db(), project.recordId, written.recordRevision)
  return unretireProject(name)
}

type ProjectSettingsValidationContext = {
  validateKeyPrefixes?: boolean
  currentProjectName?: string
  projectNameAfterWrite?: string
  register?: Pick<Project, 'name' | 'settings'>[]
  enabledLensIds?: readonly string[]
  enabledLensSpaceId?: string | null
}

function keyPrefixProblems(value: unknown, context: ProjectSettingsValidationContext): string[] {
  if (!context.validateKeyPrefixes) return []
  if (!Array.isArray(value) || value.length === 0) {
    return ['keyPrefixes must be a non-empty array of plain prefixes']
  }
  const problems: string[] = []
  const seen = new Set<string>()
  const occupied = new Set(
    (context.register ?? [])
      .filter((project) => project.name !== context.currentProjectName)
      .flatMap((project) => project.settings.keyPrefixes ?? []),
  )
  for (const prefix of value) {
    if (typeof prefix !== 'string' || !/^[A-Z][A-Z0-9]*$/.test(prefix)) {
      problems.push(
        'keyPrefixes must contain only plain prefixes (A-Z and digits, starting with a letter)',
      )
      continue
    }
    if (
      prefix === 'TASK' &&
      (context.projectNameAfterWrite ?? context.currentProjectName) !== DEFAULT_LOCAL_PROJECT_NAME
    ) {
      problems.push('key prefix TASK is reserved')
    }
    if (seen.has(prefix)) problems.push(`key prefix ${prefix} is repeated`)
    if (occupied.has(prefix))
      problems.push(`key prefix ${prefix} is already used by another project`)
    seen.add(prefix)
  }
  return problems
}

function workerCheckProblems(value: unknown): string[] {
  if (value === undefined || (typeof value === 'string' && value.trim())) return []
  return ['workerCheck must be a non-empty string']
}

function mcpServerNameProblems(
  settings: ProjectSettings,
  context: ProjectSettingsValidationContext,
): string[] {
  if (!Array.isArray(settings.mcp?.servers)) return []
  const occupied = new Map<string, string>()
  for (const project of context.register ?? []) {
    if (project.name === context.currentProjectName) continue
    for (const declaration of project.settings.mcp?.servers ?? []) {
      const name = (declaration as { name?: unknown } | null)?.name
      if (typeof name === 'string') occupied.set(name, project.name)
    }
  }
  return settings.mcp.servers.flatMap((declaration, index) => {
    const name = (declaration as { name?: unknown } | null)?.name
    if (typeof name !== 'string') return []
    const project = occupied.get(name)
    return project
      ? [
          `mcp.servers.${index}.name ${JSON.stringify(name)} is already declared by project ${project}; run \`${PLATFORM_SLUG} project set ${project}\` to rename or remove it`,
        ]
      : []
  })
}

const GITHUB_REPOSITORY_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/

function repositoryProblems(value: unknown, context: ProjectSettingsValidationContext): string[] {
  if (value === undefined) return []
  const project = context.projectNameAfterWrite ?? context.currentProjectName
  if (typeof value === 'string' && GITHUB_REPOSITORY_PATTERN.test(value)) return []
  const condition = `${project ? `project ${project} ` : ''}settings.repository must be a GitHub owner/name`
  if (!project) return [condition]
  return [
    renderRefusal(
      refusal('project.repository-format', condition, {
        kind: 'command',
        argv: [
          PLATFORM_SLUG,
          'project',
          'set',
          project,
          '--settings',
          `'{"repository":"<owner>/<name>"}'`,
        ],
      }),
    ),
  ]
}

function createThroughChangeProblems(worktree: WorktreeTool | undefined): string[] {
  return worktree?.create_through_change !== undefined &&
    typeof worktree.create_through_change !== 'boolean'
    ? ['worktree.create_through_change must be a boolean']
    : []
}

export function validateProjectSettings(
  settings: ProjectSettings,
  mode: SettingsObjectMode,
  projectPath?: string,
  context: ProjectSettingsValidationContext = {},
): string[] {
  const problems = [
    ...validateProjectInjectionSettings(settings, mode),
    ...validateCreate(settings.worktree?.create as unknown, 'worktree.create', CREATE_VARS),
    ...validateCreate(
      settings.worktree?.readonly_create as unknown,
      'worktree.readonly_create',
      new Set(['path', 'base']),
    ),
    ...validateReadonlyProvision(settings.worktree?.readonly_provision),
    ...retiredReadonlyDockerProblems(settings.worktree),
    ...sweepHonorsHeldProblems(settings.worktree),
    ...trackedRecipeProblems(settings.worktree, projectPath),
    ...projectSpaceProblems(settings.space),
    ...autonomyProblems(settings.autonomy),
    ...projectChecksProblems(settings.checks, mode),
    ...managedContextProblems(settings.managedContext),
    ...canonMirrorKeyProblems(settings.canonMirrorKey),
    ...projectSearchProblems(settings.search, mode),
    ...projectNotesProblems(settings.notes, mode),
    ...keyPrefixProblems(settings.keyPrefixes, context),
    ...mainStackProblems(settings.mainStack, mode),
    ...reviewLensProblems(settings.review, context.enabledLensIds, context.enabledLensSpaceId),
    ...mcpSettingsProblems(settings.mcp),
    ...mcpServerNameProblems(settings, context),
    ...visibilityProblems(settings.visibility),
    ...repositoryProblems(settings.repository, context),
    ...createThroughChangeProblems(settings.worktree),
    ...focusedTestsProblems(settings.focusedTests),
    ...gateInputProblems(settings.gateInput),
    ...gateToolingProblems(settings.gateTooling),
    ...workerCheckProblems(settings.workerCheck),
    ...projectAgentKeyProblems(settings.agentKeys),
    ...treeRunScriptProblems(
      context.projectNameAfterWrite ?? context.currentProjectName,
      settings,
      mode,
    ),
  ]

  if (invalidOptionalStringArray(settings.secretPaths)) {
    problems.push('secretPaths must be an array of non-empty path strings')
  }
  if (invalidOptionalStringArray(settings.workerMcpServers))
    problems.push('workerMcpServers must be an array of non-empty strings')
  if (settings.requireCleanMain !== undefined && typeof settings.requireCleanMain !== 'boolean') {
    problems.push('requireCleanMain must be a boolean')
  }
  if (
    settings.mcpServer !== undefined &&
    (typeof settings.mcpServer !== 'string' || !settings.mcpServer.trim())
  ) {
    problems.push('mcpServer must be a non-empty string')
  }
  const readonly = settings.worktree?.readonly_create
  if (readonly && !createHasPlaceholder(readonly, 'path')) {
    problems.push('worktree.readonly_create must contain {path}')
  }
  if (readonly && !createHasPlaceholder(readonly, 'base')) {
    problems.push('worktree.readonly_create must contain {base}')
  }
  const readonlyRemove = settings.worktree?.readonly_remove
  if (readonlyRemove !== undefined) {
    if (typeof readonlyRemove !== 'string' || !readonlyRemove.trim()) {
      problems.push('worktree.readonly_remove must be a non-empty template')
    } else {
      const unknown = placeholders(readonlyRemove).find((name) => name !== 'path')
      if (unknown)
        problems.push(`worktree.readonly_remove contains unknown placeholder {${unknown}}`)
      if (!placeholders(readonlyRemove).includes('path')) {
        problems.push('worktree.readonly_remove must contain {path}')
      }
    }
  }
  return problems
}

function trackedRecipeProblems(worktree: WorktreeTool | undefined, projectPath?: string): string[] {
  const problems: string[] = []
  if (worktree?.recipePath !== undefined && typeof worktree.recipePath !== 'string') {
    problems.push('recipe path rule: worktree.recipePath must be a string')
    return problems
  }
  const resolution = resolvedProjectWorktreeLifecycle(worktree, projectPath, existsSync)
  if (resolution.form === 'tracked-recipe') {
    if (resolution.source === 'inferred') return problems
    const pointerProblems = recipePointerErrors(resolution.recipePath).map(
      (problem) => `worktree.recipePath: ${problem}`,
    )
    problems.push(...pointerProblems)
    if (!pointerProblems.length && projectPath) {
      const loaded = loadTrackedRecipe(projectPath, resolution.recipePath)
      if (!loaded.ok) problems.push(...loaded.errors)
    }
  }
  return problems
}

/**
 * Validate a stored row without re-refusing its unchanged legacy create string.
 *
 * A stored row is ALWAYS read in strip mode, whatever the caller is about to
 * write: the register is written by one binary and read by another, so a key a
 * newer binary wrote is the ordinary case and refusing it here takes the whole
 * project, and every workflow that needs it, out of the register at once.
 */
export function validateStoredProjectSettings(
  settings: ProjectSettings,
  projectPath?: string,
): string[] {
  const legacy = 'worktree.create is a shell string; migrate it (DEV-308)'
  return validateProjectSettings(settings, 'strip', projectPath).filter(
    (problem) => !(typeof settings.worktree?.create === 'string' && problem === legacy),
  )
}

/**
 * The keys a register write must still refuse out of what its caller supplied.
 *
 * Every other issue is judged on the row the write produces, because a patch is
 * partial and the stored row completes it: `--settings '{"tracker":{"reviewStages":…}}'`
 * is a complete tracker once merged, and refusing it for the keys it did not
 * mention would refuse the remedy every refusal message prints. Only a key this
 * binary does not know is settled by the supplied object alone, and strip mode
 * reports everything strict mode reports except those, so the difference between
 * the two modes over the same supplied object is exactly them — over the whole
 * settings grammar, which is why this lives beside it rather than in the
 * injection module that owns only part of it.
 */
export function suppliedUnknownKeyProblems(supplied: Record<string, unknown>): string[] {
  const settings = supplied as ProjectSettings
  const dropped = new Set(validateProjectSettings(settings, 'strip'))
  return validateProjectSettings(settings, 'strict').filter((problem) => !dropped.has(problem))
}

/**
 * The problems one register write must refuse: the row it produces, read in
 * strip mode so a key a newer binary wrote survives the update, plus the keys
 * its caller supplied, which only strict mode settles. Both update commands
 * ask this, so the split between the two modes is decided in one place.
 */
export function validateRegisterWrite(input: {
  merged: ProjectSettings
  supplied?: Record<string, unknown>
  projectPath?: string
  context?: ProjectSettingsValidationContext
}): string[] {
  return [
    ...new Set([
      ...validateProjectSettings(input.merged, 'strip', input.projectPath, input.context),
      ...treeRunScriptProblems(
        input.context?.projectNameAfterWrite ?? input.context?.currentProjectName,
        input.merged,
        'strict',
      ),
      ...(input.supplied ? suppliedUnknownKeyProblems(input.supplied) : []),
    ]),
  ]
}

export type RegisterBranchCheck = {
  head: string | null
  landing: string | null
  canonIntegration: string | null
  problems: string[]
}

/** Choose the detached-checkout message from facts already gathered by the git adapter. */
export function detachedCheckoutDecision(
  landing: string | null,
  detached: boolean,
  tagsAtHead: readonly string[],
  checkoutPath: string,
  projectName: string,
): string | null {
  if (!landing || !detached) return null
  const releaseTag = [...tagsAtHead].sort().find((tag) => releaseTagVersion(tag) !== null)
  return releaseTag
    ? `release tag ${releaseTag} is checked out; a development checkout stays on its landing branch ${landing}\n` +
        `cleared by: ${returnMainCheckoutToTrunkCommand(checkoutPath, landing)}`
    : `checkout HEAD is detached, not landing branch ${landing}\n` +
        registerBranchRemedy(landing, checkoutPath, projectName)
}

function registerBranchRemedy(landing: string, checkoutPath: string, projectName: string): string {
  return (
    `cleared by: ${returnMainCheckoutToTrunkCommand(checkoutPath, landing)} or correct it with ${PLATFORM_SLUG} project set ${projectName} ` +
    `--settings '{"trunk":"<branch>"}'`
  )
}

/** Verify branch facts at registration time; never guess a detached HEAD. */
export function registerBranchCheck(
  project: Pick<Project, 'name' | 'path' | 'settings'>,
): RegisterBranchCheck {
  const landing = declaredTrunk(project.settings)
  const headResult = gitAt(project.path, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  const head = headResult.code === 0 ? headResult.stdout.trim() || null : null
  const tagResult =
    headResult.code === 1 ? gitAt(project.path, ['tag', '--points-at', 'HEAD']) : null
  const tagsAtHead =
    tagResult?.code === 0 ? tagResult.stdout.trim().split('\n').filter(Boolean) : []
  const detachedDecision = detachedCheckoutDecision(
    landing,
    head === null,
    tagsAtHead,
    project.path,
    project.name,
  )
  let canonIntegration: string | null = null
  const canonPath = join(project.path, 'AGENTS.md')
  if (existsSync(canonPath)) {
    const canon = readFileSync(canonPath, 'utf8')
    const match = canon.match(
      /\bintegration branch\s+(?:is|:)\s*[`'"]?([A-Za-z0-9](?:[A-Za-z0-9._/-]*[A-Za-z0-9])?)/i,
    )
    canonIntegration = match?.[1] ?? null
  }
  const problems: string[] = []
  if (landing && head !== landing) {
    problems.push(
      detachedDecision ??
        `checkout HEAD is ${head ?? 'detached'}, not landing branch ${landing}\n${registerBranchRemedy(landing, project.path, project.name)}`,
    )
  }
  if (landing && canonIntegration && canonIntegration !== landing) {
    problems.push(
      `canon names integration branch ${canonIntegration}, not landing branch ${landing}`,
    )
  }
  const production =
    typeof project.settings.productionBranch === 'string'
      ? project.settings.productionBranch.trim()
      : ''
  if (landing && production && production === landing) {
    problems.push(`production branch ${production} must be distinct from landing branch ${landing}`)
  }
  return {
    head,
    landing,
    canonIntegration,
    problems,
  }
}

export function assertRegisterBranches(
  project: Pick<Project, 'name' | 'path' | 'settings'>,
  check: RegisterBranchCheck = registerBranchCheck(project),
): void {
  if (!check.problems.length) return
  throw new Error(
    `${project.name}: ${check.problems.join('; ')}\n` +
      'invariant: the register landing branch agrees with the main checkout and its integration-branch canon',
  )
}

export function assertRegisterVisibility(
  project: Pick<Project, 'name' | 'path' | 'settings'>,
  lookup: ForgeVisibilityLookup = githubForgeVisibilityLookup,
): string | null {
  const declared = project.settings.visibility
  if (!declared) return null
  const repository = currentProjectRepository(project)
  if (!repository) {
    throw new Error(
      `${project.name}: could not resolve a GitHub owner/name from origin\n` +
        'cleared by: configure a GitHub origin, or leave repository visibility undeclared',
    )
  }
  assertForgeVisibility({ project: project.name, repository, declared, lookup })
  return repository
}

/** Current canonical GitHub owner/name read only from the registered checkout's origin. */
export function currentProjectRepository(project: Pick<Project, 'path'>): string | null {
  const origin = gitAt(project.path, ['remote', 'get-url', 'origin'])
  return origin.code === 0 ? githubRepository(origin.stdout) : null
}

/** Record the checkout's GitHub identity, refusing a declaration for another repository. */
export function verifyAndRecordProjectRepository(
  project: Pick<Project, 'name' | 'path' | 'settings'>,
): void {
  const current = currentProjectRepository(project)
  const repository = recordedProjectRepository({
    project: project.name,
    declared: project.settings.repository,
    current,
  })
  if (repository) project.settings.repository = repository
}

const MAIN_CHECKOUT_INVARIANT = 'A registered main checkout stays clean; work happens in a worktree'

/** Default ON. Only an explicit false is an exemption. */
function requiresCleanMain(settings: ProjectSettings): boolean {
  return settings.requireCleanMain !== false
}

/** The directory under a registered checkout where Bottega creates disposable trees. */
export function mainCheckoutWorktreeHint(projectPath: string): string {
  return join(projectPath, ...MAIN_CHECKOUT_WORKTREE_RELATIVE_SEGMENTS)
}

type MainCheckoutInspection = {
  dirtyTracked: string[]
  untracked: string[]
  sequence: SequenceState
}

/**
 * Cleanliness of one main checkout.
 *
 * Encoded, not inferred:
 * - tracked modifications block
 * - an in-progress sequence blocks (merge / cherry-pick / rebase / revert /
 *   am / bisect); residue of a pseudo-ref over a clean tree does not —
 *   refusing residue would incorrectly block an otherwise clean tree
 * - untracked files warn and do not block (orchestrator.db and build output live there)
 * - ignored files are silent
 * - submodules: `--ignore-submodules=untracked`, so a dirty gitlink or tracked
 *   change inside a submodule still blocks, and untracked files inside a
 *   submodule are not this checkout's untracked set
 *
 * Dirty check is `git --no-optional-locks status --porcelain=v1`. It does
 * not write the index. Unrunnable git is
 * INDETERMINATE: this returns null and the caller fails open. A false
 * refusal on a clean tree is worse than a missed dirty one.
 *
 * The registered path must be the git toplevel; a subdirectory is not a main
 * checkout and is left alone.
 */
function inspectMainCheckout(projectPath: string): MainCheckoutInspection | null {
  const toplevel = gitToplevel(projectPath)
  if (!toplevel || !resolvedPathsEqual(projectPath, toplevel)) return null
  const state = inspectCheckout(projectPath)
  if (state.cleanliness === 'indeterminate') return null
  return {
    dirtyTracked: state.dirtyTracked,
    untracked: state.untracked,
    sequence: state.sequence,
  }
}

function mainCheckoutRefusal(
  project: Pick<Project, 'name' | 'path'>,
  dirtyTracked: string[],
): string {
  const hint = mainCheckoutWorktreeHint(project.path)
  return (
    `${project.name}: main checkout ${project.path} has tracked modifications: ${dirtyTracked.join(', ')}\n` +
    `work from a worktree under ${hint} instead\n` +
    `invariant: ${MAIN_CHECKOUT_INVARIANT}\n` +
    `cleared by: ${PLATFORM_SLUG} run start --cwd ${shellQuote(`${hint}/<tree>`)}`
  )
}

function sequenceClearCommand(kind: SequenceKind, path: string): string {
  const quoted = shellQuote(path)
  if (kind === 'bisect') return `git -C ${quoted} bisect reset`
  if (kind === 'am') return `git -C ${quoted} am --abort`
  return `git -C ${quoted} ${kind} --abort`
}

function mainCheckoutSequenceRefusal(
  project: Pick<Project, 'name' | 'path'>,
  kind: SequenceKind,
): string {
  const hint = mainCheckoutWorktreeHint(project.path)
  if (kind === 'cherry-pick') {
    return (
      `${project.name}: main checkout ${project.path} has cherry-pick state; git status cannot distinguish ` +
      `a live empty cherry-pick from a leftover CHERRY_PICK_HEAD\n` +
      `work from a worktree under ${hint} instead\n` +
      `invariant: ${MAIN_CHECKOUT_INVARIANT}\n` +
      `inspect with: git -C ${shellQuote(project.path)} status`
    )
  }
  return (
    `${project.name}: main checkout ${project.path} has an in-progress ${kind}\n` +
    `work from a worktree under ${hint} instead\n` +
    `invariant: ${MAIN_CHECKOUT_INVARIANT}\n` +
    `cleared by: ${sequenceClearCommand(kind, project.path)}`
  )
}

/** Throws on tracked dirt or an in-progress sequence. Returns an untracked warning, or null when silent. */
export function assertMainCheckoutClean(
  project: Pick<Project, 'name' | 'path' | 'settings'>,
): string | null {
  if (!requiresCleanMain(project.settings)) return null
  const inspection = inspectMainCheckout(project.path)
  if (!inspection) return null
  if (inspection.sequence.status === 'in-progress') {
    throw new Error(mainCheckoutSequenceRefusal(project, inspection.sequence.kind))
  }
  if (inspection.dirtyTracked.length) {
    throw new Error(mainCheckoutRefusal(project, inspection.dirtyTracked))
  }
  if (!inspection.untracked.length) return null
  const hint = mainCheckoutWorktreeHint(project.path)
  return (
    `! ${project.name}: main checkout ${project.path} has untracked files: ${inspection.untracked.join(', ')}\n` +
    `  they do not block dispatch; work from a worktree under ${hint}`
  )
}

function configuredHooksPath(projectPath: string): string | null {
  if (existsSync(join(projectPath, '.githooks'))) return join(projectPath, '.githooks')
  const configured = gitAt(projectPath, ['config', '--path', 'core.hooksPath'])
  if (configured.code === 0) {
    const value = configured.stdout.trim()
    if (value) return value.startsWith('/') ? value : resolve(projectPath, value)
  }
  const gitHooks = join(projectPath, '.git', 'hooks')
  return existsSync(gitHooks) ? gitHooks : null
}

/** Doctor: a gate that declares nothing while the hooks directory carries pre-commit checks. */
export function undeclaredCommitHooks(project: Project): string | null {
  if (typeof project.settings.gate === 'string' && project.settings.gate.trim()) return null
  const hooks = configuredHooksPath(project.path)
  if (!hooks) return null
  const checks = ['pre-commit', 'commit-msg', 'pre-push'].filter((name) =>
    existsSync(join(hooks, name)),
  )
  if (!checks.length) return null
  return `${project.name}: gate undeclared while hooks carry pre-commit checks (${checks.join(', ')} in ${hooks})`
}

/**
 * Guess a stack by looking at what a checkout contains.
 *
 * Only ever used to SUGGEST a value when registering, never to decide one at
 * routing time. A guess that runs on every routing decision is a guess nobody
 * ever reviews; a guess offered once, at the moment a person is registering the
 * project and looking straight at it, is a convenience they can correct.
 */
export function sniffStack(path: string): string | null {
  const has = (f: string) => existsSync(join(path, f))
  const read = (f: string) => {
    try {
      return readFileSync(join(path, f), 'utf8')
    } catch {
      return ''
    }
  }
  const parts: string[] = []
  if (has('composer.json')) parts.push('php')
  if (has('artisan')) parts.push('laravel')
  const pkg = has('package.json') ? read('package.json') : ''
  if (pkg && !parts.length) parts.push('node')
  for (const [dep, label] of [
    ['"vue"', 'vue'],
    ['"react"', 'react'],
    ['"next"', 'next'],
    ['"svelte"', 'svelte'],
    ['drizzle', 'drizzle'],
  ] as const) {
    if (pkg.includes(dep)) parts.push(label)
  }
  if (has('go.mod')) parts.push('go')
  if (has('Cargo.toml')) parts.push('rust')
  if (has('pyproject.toml') || has('requirements.txt')) parts.push('python')
  return parts.length ? parts.join('-') : null
}

/**
 * Ways a project's worktree settings contradict themselves.
 *
 * A settings write used to merge only one level deep, so updating
 * `worktree.notes` replaced the whole `worktree` object and silently discarded
 * its create, remove, sweep and branch template. One project spent hours in that
 * state — a `create` command with no branch template, so every run was handed
 * `orch/<id>`, which its own script correctly refuses. The merge is deep now
 * and cannot do that again, but nothing would have NOTICED, and the state is
 * cheap to recognize: a tool that can make a worktree and not remove one is
 * incoherent however it got that way.
 *
 * Reported, never enforced. A half-configured project should say so and keep
 * working, not refuse to run.
 */
export function worktreeWarnings(p: Project): string[] {
  const w = p.settings.worktree
  if (!w) return []
  const resolved = resolvedProjectWorktreeLifecycle(w, p.path, existsSync)
  const out: string[] = []
  if (w.create && !w.remove) {
    out.push('has a create command but no remove: orchestrator cannot tear down what it makes')
  }
  if (w.create && w.recipe) {
    out.push('declares both create and recipe; create wins and the recipe is ignored')
  }
  if (resolved.form === 'none') {
    out.push(
      `declares no worktree lifecycle and has no ${DEFAULT_PROJECT_CONFIG_PATH}, so it cannot make a worktree at all`,
    )
  }
  /*
   * Only for a project running its OWN script.
   *
   * That script may enforce a branch format, and orchestrator's default `orch/<id>` is
   * what it then refuses — which is how this was found, twice. A recipe project
   * has no such script: orchestrator names the branch itself, so the default is correct
   * and warning about it would be noise on the one project that cannot have the
   * problem.
   */
  if (w.create && !w.branch) {
    out.push(
      'has a create command but no branch template, so runs get orch/<id> - ' +
        'which a project enforcing a branch format will reject',
    )
  }
  if (createHasPlaceholder(w.create, 'seed') && !w.seeds?.length) {
    out.push(
      'has a create command with a {seed} placeholder but no seeds list, so orchestrator cannot ' +
        'say which values are valid',
    )
  }
  return out
}
