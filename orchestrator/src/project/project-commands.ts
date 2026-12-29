// concern: project-commands
/**
 * Knows project-register command semantics, validation, and presentation. Must
 * not know runs, routing, transports, reviews, the CLI, or worktrees by value.
 */
import { existsSync } from 'node:fs'
import { requestedSpace } from '../../../shared/command-space.ts'
import { checkCommandProjectSpace, commandSpaceProjects } from '../record/record-command-space.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { declaredTrunk } from '../../../shared/project-trunk.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { refusal } from '../../../shared/refusal.ts'
import { renderRemovalReport as renderRecordRemovalReport } from '../../../shared/removal-report.ts'
import { db, tryWriteContention, writeTransaction } from '../database/db.ts'
import { listLenses, selectProjectProfile } from '../lens/lenses.ts'
import { credentialLinesFromRead } from '../mcp/mcp-credential-literal.ts'
import { readMcpConfigResult } from '../mcp/mcp-probe.ts'
import { effectiveProjectSpace } from '../project-space.ts'
import {
  pullRecordCataloguesForSpace,
  RecordCataloguePullError,
} from '../record/record-cache-catalogues.ts'
import { RefusalError } from '../refusal-error.ts'
import { passRefusal } from '../refusal-override/refusal-override-pass.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'
import { migrateCreate } from '../worktree/worktree-template.ts'
import {
  decideProjectLandingBranch,
  inferredProjectLandingBranchRegisterRefusal,
} from './project-add-decision.ts'
import { projectAddDecision } from './project-add-record.ts'
import { type ProjectSpaceFillRow, planProjectSpaceFill } from './project-fill-space.ts'
import { spaceFillNeedsRuling } from './project-fill-space-decision.ts'
import { hostedListFromFlags } from './project-hosted-list.ts'
import {
  hostedProjectDestination,
  purgeProjectInHostedRecord,
  refuseHostedProjectSpaceChange,
} from './project-hosted-write.ts'
import { listedProjectJson, projectProblems } from './project-list-json.ts'
import { fillProjectRecordIds } from './project-record-identity.ts'
import { registerLocalProject } from './project-registration.ts'
import { formatProjectRelink, relinkProjectByName } from './project-relink.ts'
import { persistLocalProjectSet } from './project-rename.ts'
import { projectSetSettingsPatch } from './project-set-space.ts'
import { stableSettingsJson } from './project-settings.ts'
import {
  mergeProjectSettings,
  type SettingsPatchEffect,
  settingsPatchEffect,
} from './project-settings-patch.ts'
import { skipLegacyCreateMigration } from './project-settings-refusals.ts'
import { stepSettingWriteProblems } from './project-step-settings.ts'
import type { ForgeVisibilityLookup } from './project-visibility.ts'
import { projectVisibilityLookup } from './project-visibility-credential.ts'
import {
  verifyAndRecordVisibility,
  verifyWrittenVisibility,
  writesVisibility,
} from './project-visibility-record.ts'
import {
  assertProjectRename,
  assertRegisterBranches,
  currentProjectRepository,
  isProjectRepository,
  type Project,
  type ProjectSettings,
  projectByName,
  projectLocalPurgeRefusals,
  projectRowByName,
  projects,
  purgeLocalProjectRows,
  pushProjects,
  readOriginHeadBranch,
  registerBranchCheck,
  removeProject,
  retiredProjectByName,
  retiredProjectRefusal,
  retireWrittenProject,
  sniffStack,
  treeRunScriptProblems,
  unretireWrittenProject,
  upsertProject,
  validateProjectSettings,
  validateRegisterWrite,
  verifyAndRecordProjectRepository,
  worktreeWarnings,
  writeHostedProject,
} from './projects.ts'

type ProjectFlags = {
  has(name: string): boolean
  flag(name: string): string | undefined
}
type ProjectPresentation = {
  log(...values: unknown[]): void
  cwd(): string
  exitCode?(code: number): void
}

async function relinkProjectCommand(
  name: string | undefined,
  presentation: ProjectPresentation,
): Promise<void> {
  if (!name) throw new Error(`${PLATFORM_SLUG} project relink <name>`)
  const result = await relinkProjectByName(name)
  presentation.log(
    result.status === 'no-namesake'
      ? `${name}: no hosted project with this name; identity unchanged`
      : formatProjectRelink(result),
  )
}

async function selectProfileCommand(
  argv: string[],
  flags: ProjectFlags,
  presentation: ProjectPresentation,
): Promise<void> {
  const name = argv[2],
    axis = flags.flag('axis'),
    profile = flags.flag('name'),
    reason = flags.flag('reason'),
    versionText = flags.flag('version')
  if (!name || !axis || !profile || !reason?.trim())
    throw new Error(
      `${PLATFORM_SLUG} project select-profile <project> --axis A --name N [--lens ID] [--version N] --reason TEXT`,
    )
  const version = versionText === undefined ? undefined : Number(versionText)
  const result = await selectProjectProfile({
    project: name,
    axis,
    name: profile,
    lensId: flags.flag('lens'),
    version,
    reason,
  })
  presentation.log(
    flags.has('json')
      ? JSON.stringify(result)
      : `selected ${axis}/${profile} for ${name}${flags.flag('lens') ? ` lens ${flags.flag('lens')}` : ' all lenses'}`,
  )
}

const enabledLensIds = (spaceId: string | null): string[] =>
  listLenses(db(), spaceId)
    .filter((lens) => lens.enabled)
    .map((lens) => lens.id)

function emptyProjectListMessage(retired: boolean): string {
  if (retired) return 'no retired projects.'
  return (
    'no projects registered.\n\n' +
    `  ${PLATFORM_SLUG} project add <path> [--name X] [--stack Y] [--no-canon] [--json]\n` +
    `  ${PLATFORM_SLUG} project retire <name> [--undo]\n\n` +
    'The stack is what lets routing tell "good at PHP" from "good at Vue";\n' +
    'two projects sharing one stack pool their evidence.'
  )
}

function printProjectRows(all: Project[], presentation: ProjectPresentation): void {
  for (const p of all) {
    const retiredMark = p.retiredAt ? '  retired' : ''
    presentation.log(
      `${p.name.padEnd(14)} ${(p.stack ?? '—').padEnd(22)} ` +
        `${p.canon ? 'canon' : '     '}  managed-context=${p.settings.managedContext === true}  ${p.path}${retiredMark}`,
    )
    const keys = Object.keys(p.settings)
    if (keys.length) presentation.log(`${' '.repeat(14)} settings: ${keys.join(', ')}`)
    for (const problem of projectProblems(p)) {
      presentation.log(`${p.name}: ${problem}`)
    }
    // Reported, not enforced: a half-configured project should say so and
    // keep working. Every one of these is a state that has actually
    // happened rather than one imagined here.
    for (const w of worktreeWarnings(p)) {
      presentation.log(`${' '.repeat(14)} ! ${w}`)
    }
  }
}

async function listProjectsCommand(
  flags: ProjectFlags,
  presentation: ProjectPresentation,
): Promise<void> {
  const retired = flags.has('retired')
  const selected = await commandSpaceProjects()
  const all = projects({ retired }).filter(({ name }) => !selected || selected.has(name))
  /**
   * PUBLISHED, because hub cannot import this concern and must not open
   * `orchestrator.db`.
   *
   * The boundary check forbids the import and a shared database would make
   * two concerns one, so what another concern needs is emitted here — the
   * same contract `bottega run state` already serves the dashboard under. A
   * project's identity, stack and settings are exactly the facts hub needs
   * to stop knowing four repository names of its own.
   */
  if (flags.has('json')) {
    presentation.log(JSON.stringify(all.map(listedProjectJson)))
    return
  }
  if (!all.length) {
    presentation.log(emptyProjectListMessage(retired))
    return
  }
  printProjectRows(all, presentation)
}

async function validateDeclaredSpace(
  settingsPatch: unknown,
  requireMembership: (space: string) => Promise<unknown>,
): Promise<void> {
  if (!settingsPatch || typeof settingsPatch !== 'object' || Array.isArray(settingsPatch)) return
  if (!Object.hasOwn(settingsPatch, 'space')) return
  const space = (settingsPatch as { space?: unknown }).space
  if (space === null || space === undefined) return
  if (typeof space !== 'string' || !space.trim()) return
  await requireMembership(space)
}

export type AddProjectInput = {
  path: string
  name: string
  stack: string | null
  canon: boolean
  settings: ProjectSettings
  stackWasRequested?: boolean
  selectedSpace?: string
}

type ProjectAddCandidate = Omit<Project, 'settings'> & { settings: ProjectSettings }

/** Refuses a project declaration with incomplete worktree settings unless the entry passes it. */
function assertCompleteDeclaration(problems: string[], projectName: string): void {
  if (!problems.length) return
  if (passRefusal('project.incomplete-declaration', { kind: 'project', id: projectName })) return
  throw new RefusalError(
    refusal(
      'project.incomplete-declaration',
      problems.join('\n'),
      overrideRemedy('project.incomplete-declaration'),
    ),
  )
}

function resolveProjectAddLandingBranch(candidate: ProjectAddCandidate): {
  candidate: ProjectAddCandidate
  source: 'declared' | 'origin/HEAD' | null
} {
  const declared = declaredTrunk(candidate.settings)
  const gitWorkTree = isProjectRepository(candidate)
  const remoteDefaultBranch =
    !declared && gitWorkTree
      ? readOriginHeadBranch(candidate.path)
      : { branch: null, timedOut: false, exitCode: 0 }
  const decision = decideProjectLandingBranch({
    path: candidate.path,
    settings: candidate.settings,
    gitWorkTree,
    remoteDefaultBranch,
  })
  if (decision.kind === 'refuse') throw new Error(decision.reason)
  if (decision.kind !== 'branch') return { candidate, source: null }
  return {
    candidate: {
      ...candidate,
      settings: { ...candidate.settings, trunk: decision.trunk },
    },
    source: decision.source,
  }
}

function assertProjectAddRegisterBranches(
  candidate: ProjectAddCandidate,
  source: 'declared' | 'origin/HEAD' | null,
): void {
  try {
    assertRegisterBranches(candidate)
  } catch (error) {
    if (source !== 'origin/HEAD') throw error
    const condition = error instanceof Error ? error.message : String(error)
    throw new Error(inferredProjectLandingBranchRegisterRefusal(condition), { cause: error })
  }
}

async function pullProjectAddCatalogues(
  input: AddProjectInput,
  targetSpace: { id: string; label: string },
): Promise<void> {
  try {
    await pullRecordCataloguesForSpace(db(), targetSpace.id)
  } catch (error) {
    if (!(error instanceof RecordCataloguePullError)) throw error
    const retry = `${PLATFORM_SLUG} project add ${JSON.stringify(input.path)} --name ${JSON.stringify(input.name)}${input.selectedSpace ? ` --space ${JSON.stringify(input.selectedSpace)}` : ''}`
    throw new Error(
      `failed to pull ${error.stream} catalogue for record space ${targetSpace.label}: ${error.message}\ncleared by: restore access to that hosted stream, then retry \`${retry}\``,
      { cause: error },
    )
  }
}

export async function addProject(
  input: AddProjectInput,
  requireMembership: (space: string) => Promise<unknown>,
): Promise<{
  project: Project
  wasRetired: boolean
  trunkSource: 'declared' | 'origin/HEAD' | null
  adoptedSpace?: string
}> {
  if (!existsSync(input.path)) throw new Error(`no such directory: ${input.path}`)
  const malformed = validateProjectSettings(input.settings, 'strict', input.path, {
    validateKeyPrefixes: Object.hasOwn(input.settings, 'keyPrefixes'),
    currentProjectName: input.name,
    register: projects(),
  })
  if (malformed.length) throw new Error(malformed.join('\n'))
  await validateDeclaredSpace(input.settings, requireMembership)
  const resolved = await projectAddDecision({
    name: input.name,
    requestedStack: input.stack,
    stackWasRequested: input.stackWasRequested === true,
    requestedSettings: input.settings,
    selectedSpace: input.selectedSpace,
  })
  const { decision, targetSpace } = resolved
  if (decision.kind === 'refuse') throw new Error(decision.reason)
  if (targetSpace) await pullProjectAddCatalogues(input, targetSpace)
  const initialCandidate = {
    recordId: decision.kind === 'adopt' ? decision.recordId : newRecordId(),
    recordRevision: decision.kind === 'adopt' ? decision.recordRevision : null,
    name: input.name,
    path: input.path,
    stack: decision.kind === 'adopt' ? decision.stack : input.stack,
    canon: input.canon,
    retiredAt: null,
    settings: decision.settings,
  }
  const { candidate, source: trunkSource } = resolveProjectAddLandingBranch(initialCandidate)
  // Adopting merges the hosted row's settings with the requested ones, so the
  // merged row is read in strip mode; the requested settings were refused
  // strictly above.
  const adoptedMalformed = validateProjectSettings(candidate.settings, 'strip', input.path, {
    validateKeyPrefixes: Object.hasOwn(candidate.settings, 'keyPrefixes'),
    currentProjectName: input.name,
    register: projects(),
    enabledLensIds: enabledLensIds(targetSpace?.id ?? null),
  })
  adoptedMalformed.push(
    ...treeRunScriptProblems(input.name, candidate.settings, 'strict'),
    ...stepSettingWriteProblems(candidate, input.settings, targetSpace?.id ?? null),
  )
  if (adoptedMalformed.length) throw new Error(adoptedMalformed.join('\n'))
  const incomplete = incompleteWorktreeProblems(candidate)
  assertCompleteDeclaration(incomplete, candidate.name)
  assertProjectAddRegisterBranches(candidate, trunkSource)
  const visibilityLookup = await projectVisibilityLookup(
    currentProjectRepository(candidate),
    candidate,
  )
  verifyAndRecordVisibility(candidate, visibilityLookup)
  const repositoryBeforeVerification = candidate.settings.repository
  verifyAndRecordProjectRepository(candidate)
  const wasRetired = Boolean(retiredProjectByName(input.name))
  const repositoryWasRecorded = repositoryBeforeVerification !== candidate.settings.repository
  const written =
    decision.kind === 'adopt' && !repositoryWasRecorded
      ? { recordId: decision.recordId, recordRevision: decision.recordRevision }
      : await writeHostedProject({
          ...candidate,
          recordRevision: candidate.recordRevision ?? null,
        })
  registerLocalProject({ ...candidate, ...written }, targetSpace?.id ?? null)
  const project = projectByName(input.name)
  if (!project) throw new Error(`project ${input.name} was not registered`)
  return {
    project,
    wasRetired,
    trunkSource,
    ...(decision.kind === 'adopt' ? { adoptedSpace: decision.space } : {}),
  }
}

async function addProjectCommand(
  argv: string[],
  flags: ProjectFlags,
  presentation: ProjectPresentation,
  requireMembership: (space: string) => Promise<unknown>,
): Promise<void> {
  const { has, flag } = flags
  const path = (argv[2] ?? presentation.cwd()).replace(/\/$/, '')
  const name = flag('name') ?? path.split('/').filter(Boolean).pop()!
  // Sniffed only as a SUGGESTION, at the one moment a person is looking
  // straight at the project and can correct it. A guess that reruns on
  // every routing decision is a guess nobody ever reviews.
  const stack = flag('stack') ?? sniffStack(path)
  let settings = {} as ProjectSettings
  if (flag('settings')) {
    try {
      settings = JSON.parse(flag('settings')!) as typeof settings
    } catch (e) {
      throw new Error(`--settings must be JSON: ${e}`)
    }
  }
  const { project, wasRetired, trunkSource, adoptedSpace } = await addProject(
    {
      path,
      name,
      stack,
      canon: !has('no-canon'),
      settings,
      stackWasRequested: has('stack'),
      selectedSpace: requestedSpace(),
    },
    requireMembership,
  )
  if (has('json')) {
    presentation.log(JSON.stringify(listedProjectJson(project)))
    return
  }
  if (adoptedSpace) {
    presentation.log(`adopted ${name} from record space ${adoptedSpace}  ${path}`)
  } else if (wasRetired) {
    presentation.log(`un-retired ${name}`)
  } else {
    const trunk = project.settings.trunk
    presentation.log(
      `registered ${name}  ${stack ?? `(no stack — ${PLATFORM_SLUG} project set ${name} --stack ...)`}  ` +
        `${trunk ? `trunk ${trunk} (${trunkSource === 'declared' ? 'declared' : 'from origin/HEAD'})  ` : ''}${path}`,
    )
  }
  for (const w of worktreeWarnings(projectByName(name)!)) {
    presentation.log(`${' '.repeat(14)} ! ${w}`)
  }
  for (const line of credentialLinesFromRead(project.name, readMcpConfigResult(project.path))) {
    presentation.log(`${' '.repeat(14)} ! ${line}`)
  }
}

export type FillAbsentProjectInput = {
  name: string
  fill: { stack?: string; settings: ProjectSettings }
}

/** Rewrite setup-owned tokens in every active project through the register write boundary. */
export async function migrateProjectSettingsText(
  rewrite: (settings: ProjectSettings) => { value: unknown; names: string[] },
): Promise<Array<{ project: string; names: string[] }>> {
  const changed: Array<{ project: string; names: string[] }> = []
  const plans: Array<{
    snapshot: Project
    settings: ProjectSettings
    names: string[]
    destinationSpaceId?: string
  }> = []
  for (const snapshot of [...projects(), ...projects({ retired: true })]) {
    const decision = rewrite(snapshot.settings)
    if (decision.names.length === 0) continue
    const settings = decision.value as ProjectSettings
    const destination = await hostedProjectDestination(snapshot.name, snapshot.settings)
    plans.push({
      snapshot,
      settings,
      names: decision.names,
      destinationSpaceId: destination?.destinationSpaceId,
    })
  }
  for (const plan of plans) {
    const { snapshot, settings } = plan
    const candidate = { ...snapshot, settings }
    const written = await writeHostedProject(
      { ...candidate, recordRevision: candidate.recordRevision ?? null },
      plan.destinationSpaceId,
    )
    writeTransaction(() => {
      const current = projectRowByName(snapshot.name)
      if (!current || JSON.stringify(current.settings) !== JSON.stringify(snapshot.settings)) {
        throw new Error(
          `project ${snapshot.name} changed during environment migration; re-run the command`,
        )
      }
      upsertProject({ ...candidate, ...written })
    })
    changed.push({ project: snapshot.name, names: plan.names })
  }
  return changed
}

export async function assertProjectSettingsMigrationWritable(
  rewrite: (settings: ProjectSettings) => { value: unknown; names: string[] },
): Promise<void> {
  for (const project of [...projects(), ...projects({ retired: true })]) {
    if (rewrite(project.settings).names.length === 0) continue
    await hostedProjectDestination(project.name, project.settings)
  }
}

export async function restoreMigratedProjectRows(rows: unknown[]): Promise<void> {
  for (const value of rows) {
    if (!value || typeof value !== 'object') throw new Error('invalid project row in setup backup')
    const project = value as Project
    if (typeof project.name !== 'string' || typeof project.path !== 'string') {
      throw new Error('invalid project row in setup backup')
    }
    const destination = await hostedProjectDestination(project.name, project.settings)
    const written = await writeHostedProject(
      { ...project, recordRevision: project.recordRevision ?? null },
      destination?.destinationSpaceId,
    )
    writeTransaction(() => upsertProject({ ...project, ...written }))
  }
}

const MAX_FILL_ABSENT_PROJECT_RESTARTS = 3

class FillAbsentProjectChanged extends Error {}

function fillAbsentSettings(current: Project, input: FillAbsentProjectInput): ProjectSettings {
  const settings = { ...current.settings }
  for (const key of Object.keys(input.fill.settings) as (keyof ProjectSettings)[]) {
    const value = input.fill.settings[key]
    if (key === 'worktree') {
      const currentWorktree = current.settings.worktree ?? {}
      const fillWorktree = value as NonNullable<ProjectSettings['worktree']>
      for (const worktreeKey of Object.keys(fillWorktree) as (keyof NonNullable<
        ProjectSettings['worktree']
      >)[]) {
        if (currentWorktree[worktreeKey] !== undefined) {
          throw new Error(
            `cannot fill worktree.${String(worktreeKey)} for ${input.name}: field is no longer absent`,
          )
        }
      }
      settings.worktree = { ...currentWorktree, ...fillWorktree }
      continue
    }
    if (current.settings[key] !== undefined) {
      throw new Error(`cannot fill ${String(key)} for ${input.name}: field is no longer absent`)
    }
    Object.assign(settings, { [key]: value })
  }
  return settings
}

function validatedFillCandidate(current: Project, input: FillAbsentProjectInput): Project {
  if (input.fill.stack !== undefined && current.stack !== null) {
    throw new Error(`cannot fill stack for ${input.name}: stack is no longer absent`)
  }
  const settings = fillAbsentSettings(current, input)
  const lensSpaceId = effectiveProjectSpace(db(), current.name)
  const malformed = validateRegisterWrite({
    merged: settings,
    supplied: input.fill.settings,
    projectPath: current.path,
    context: {
      validateKeyPrefixes: Object.hasOwn(input.fill.settings, 'keyPrefixes'),
      currentProjectName: current.name,
      register: projects(),
      enabledLensIds: enabledLensIds(lensSpaceId),
      enabledLensSpaceId: lensSpaceId,
    },
  })
  const candidate = { ...current, stack: input.fill.stack ?? current.stack, settings }
  malformed.push(...stepSettingWriteProblems(candidate, input.fill.settings, lensSpaceId))
  if (malformed.length) throw new Error(malformed.join('\n'))
  const incomplete = incompleteWorktreeProblems(candidate)
  if (incomplete.length) throw new Error(incomplete.join('\n'))
  return candidate
}

function sameProjectConfiguration(left: Project, right: Project): boolean {
  return (
    left.path === right.path &&
    left.stack === right.stack &&
    stableSettingsJson(left.settings) === stableSettingsJson(right.settings)
  )
}

type FillCandidate = { project: Project; error: null } | { project: null; error: unknown }

function fillCandidate(current: Project, input: FillAbsentProjectInput): FillCandidate {
  try {
    return { project: validatedFillCandidate(current, input), error: null }
  } catch (error) {
    return { project: null, error }
  }
}

async function writeHostedFillCandidate(
  snapshot: Project,
  candidate: FillCandidate,
): Promise<{ recordId: string; recordRevision: number | null }> {
  if (!candidate.project)
    return { recordId: snapshot.recordId, recordRevision: snapshot.recordRevision ?? null }
  const destination = await hostedProjectDestination(
    candidate.project.name,
    candidate.project.settings,
  )
  await refuseHostedProjectSpaceChange(snapshot, candidate.project.settings, destination)
  return writeHostedProject(
    { ...candidate.project, recordRevision: candidate.project.recordRevision ?? null },
    destination?.destinationSpaceId,
  )
}

/** Atomically fills setup-owned gaps without overwriting a value written since planning. */
export async function fillAbsentProjectSettings(
  input: FillAbsentProjectInput,
  dependencies: { branchChecker?: typeof registerBranchCheck } = {},
): Promise<void> {
  let candidate: Project | null = null
  for (let restart = 0; restart <= MAX_FILL_ABSENT_PROJECT_RESTARTS; restart += 1) {
    const snapshot = projectByName(input.name)
    if (!snapshot) throw new Error(`no project "${input.name}"`)
    const checked = fillCandidate(snapshot, input)
    const branchCheck = checked.project
      ? (dependencies.branchChecker ?? registerBranchCheck)(checked.project)
      : null
    try {
      const written = await writeHostedFillCandidate(snapshot, checked)
      writeTransaction(() => {
        const current = projectByName(input.name)
        if (!current) throw new Error(`no project "${input.name}"`)
        const next = fillCandidate(current, input)
        if (
          !checked.project ||
          !next.project ||
          !sameProjectConfiguration(checked.project, next.project)
        ) {
          if (!checked.project && !next.project && sameProjectConfiguration(snapshot, current)) {
            throw next.error
          }
          throw new FillAbsentProjectChanged()
        }
        assertRegisterBranches(next.project, branchCheck!)
        upsertProject({ ...next.project, ...written })
        candidate = { ...next.project, ...written }
      })
      break
    } catch (error) {
      if (!(error instanceof FillAbsentProjectChanged)) throw error
      if (restart === MAX_FILL_ABSENT_PROJECT_RESTARTS) {
        throw new Error(`project ${input.name} kept changing; run the command again`)
      }
    }
  }
  if (!candidate) throw new Error(`project ${input.name} was not updated`)
}

function incompleteWorktreeProblems(candidate: Parameters<typeof worktreeWarnings>[0]): string[] {
  return worktreeWarnings(candidate).filter(
    (warning) =>
      warning.startsWith('has a create command but no branch template') ||
      warning.startsWith('has a create command with a {seed} placeholder but no seeds list'),
  )
}

function patchedProjectSettings(project: Project, patch: Record<string, unknown> | undefined) {
  if (patch === undefined) return { settings: project.settings, patch, before: null }
  return {
    settings: mergeProjectSettings(project.settings, patch) as Project['settings'],
    patch,
    before: listedProjectJson(project).settings,
  }
}

function persistedSettingsEffect(
  before: Record<string, unknown> | null,
  project: Project,
): SettingsPatchEffect | null {
  return before ? settingsPatchEffect(before, listedProjectJson(project).settings) : null
}

function printSettingsEffect(
  effect: SettingsPatchEffect | null,
  presentation: ProjectPresentation,
): void {
  if (!effect) return
  const lines = [
    ...effect.added.map((path) => `added ${path}`),
    ...effect.changed.map((path) => `changed ${path}`),
    ...effect.removed.map((path) => `removed ${path}`),
  ]
  for (const line of lines.length ? lines : ['settings unchanged']) {
    presentation.log(`${' '.repeat(14)} ${line}`)
  }
}

function writesKeyPrefixes(patch: Record<string, unknown> | undefined): boolean {
  return Boolean(patch && Object.hasOwn(patch, 'keyPrefixes'))
}

async function persistSetProject(
  currentName: string,
  nextName: string,
  previousTrunk: string | null,
  candidate: Parameters<typeof upsertProject>[0] & {
    settings: { trunk?: unknown }
  },
  destinationSpaceId?: string,
): Promise<void> {
  const renamed = nextName === currentName ? null : assertProjectRename(currentName, nextName)
  const written = await writeHostedProject(
    { ...candidate, recordRevision: candidate.recordRevision ?? null },
    destinationSpaceId,
  )
  const nextTrunk = typeof candidate.settings.trunk === 'string' ? candidate.settings.trunk : null
  persistLocalProjectSet(renamed, currentName, nextName, { ...candidate, ...written })
  if (previousTrunk === nextTrunk) return
  tryWriteContention({
    resourceKind: 'register',
    resourceKey: nextName,
    eventKind: 'invalidation',
    cause: `trunk ${previousTrunk ?? '(unset)'} -> ${nextTrunk ?? '(unset)'}`,
  })
}

function projectSetCandidate(
  project: Project,
  currentName: string,
  flags: ProjectFlags,
  settings: Project['settings'],
): Project {
  return {
    recordId: project.recordId,
    recordRevision: project.recordRevision ?? null,
    name: flags.flag('name') ?? currentName,
    path: flags.flag('path') ?? project.path,
    stack: flags.flag('stack') ?? project.stack,
    canon: flags.has('no-canon') ? false : flags.has('canon') ? true : project.canon,
    retiredAt: project.retiredAt,
    settings,
  }
}

function validateProjectSetCandidate(
  project: Project,
  candidate: Project,
  settingsPatch: Record<string, unknown> | undefined,
  visibilityLookup?: ForgeVisibilityLookup,
): void {
  const lensSpaceId = effectiveProjectSpace(db(), project.name)
  const malformed = validateRegisterWrite({
    merged: candidate.settings,
    supplied: settingsPatch,
    projectPath: candidate.path,
    context: {
      validateKeyPrefixes:
        writesKeyPrefixes(settingsPatch) ||
        (candidate.name !== project.name && candidate.settings.keyPrefixes !== undefined),
      currentProjectName: project.name,
      projectNameAfterWrite: candidate.name,
      register: projects(),
      enabledLensIds: enabledLensIds(lensSpaceId),
      enabledLensSpaceId: lensSpaceId,
    },
  }).filter((problem) => !skipLegacyCreateMigration(project, candidate, problem))
  malformed.push(...stepSettingWriteProblems(candidate, settingsPatch, lensSpaceId))
  if (malformed.length) throw new Error(malformed.join('\n'))
  const incomplete = incompleteWorktreeProblems(candidate)
  assertCompleteDeclaration(incomplete, candidate.name)
  assertRegisterBranches(candidate)
  verifyWrittenVisibility(settingsPatch, candidate, visibilityLookup)
  verifyAndRecordProjectRepository(candidate)
}

function presentProjectSet(
  project: Project,
  settingsBefore: Record<string, unknown> | null,
  flags: ProjectFlags,
  presentation: ProjectPresentation,
): void {
  if (flags.has('json')) {
    presentation.log(JSON.stringify(listedProjectJson(project)))
    return
  }
  presentation.log(`updated ${project.name}`)
  printSettingsEffect(persistedSettingsEffect(settingsBefore, project), presentation)
  for (const warning of worktreeWarnings(project)) {
    presentation.log(`${' '.repeat(14)} ! ${warning}`)
  }
  for (const line of credentialLinesFromRead(project.name, readMcpConfigResult(project.path))) {
    presentation.log(`${' '.repeat(14)} ! ${line}`)
  }
}

async function setProjectCommand(
  argv: string[],
  flags: ProjectFlags,
  presentation: ProjectPresentation,
): Promise<void> {
  const name = argv[2]
  if (!name)
    throw new Error(
      `${PLATFORM_SLUG} project set <name> [--stack X] [--space <id-or-slug>] [--path P] [--canon|--no-canon] [--settings JSON] [--json]`,
    )
  const project = projectByName(name)
  if (!project) throw new Error(`no project "${name}"`)
  const settingsPatch = await projectSetSettingsPatch(
    flags.flag('settings'),
    requestedSpace(),
    async (space) => (await hostedProjectDestination(name, { space }))?.destinationSpaceId ?? null,
  )
  const { settings, before: settingsBefore } = patchedProjectSettings(project, settingsPatch)
  const candidate = projectSetCandidate(project, name, flags, settings)
  const repository = writesVisibility(settingsPatch) ? currentProjectRepository(candidate) : null
  validateProjectSetCandidate(
    project,
    candidate,
    settingsPatch,
    await projectVisibilityLookup(repository, candidate),
  )
  const previousTrunk = typeof project.settings.trunk === 'string' ? project.settings.trunk : null
  const destination = await hostedProjectDestination(candidate.name, candidate.settings)
  await refuseHostedProjectSpaceChange(project, candidate.settings, destination)
  await persistSetProject(
    name,
    candidate.name,
    previousTrunk,
    candidate,
    destination?.destinationSpaceId,
  )
  presentProjectSet(projectByName(candidate.name)!, settingsBefore, flags, presentation)
}

function printProjectSpaceFillRow(
  row: ProjectSpaceFillRow,
  applied: boolean,
  presentation: ProjectPresentation,
): void {
  const hosted = row.hostedSpaces.length ? row.hostedSpaces.join(', ') : '(none)'
  const declared = row.declaredSpace ?? '(none)'
  const detail =
    row.decision.kind === 'fill'
      ? ` ${row.decision.space}${applied ? ' applied' : ''}`
      : row.decision.kind === 'several-spaces'
        ? ` ${row.decision.spaces.join(', ')}`
        : row.decision.kind === 'mismatch'
          ? ` declared=${row.decision.declared} hosted=${row.decision.spaces.join(', ') || '(none)'}`
          : ''
  const needsRuling = spaceFillNeedsRuling(row.decision)
  const remedy = needsRuling ? `; remedy: ${row.remedy}` : ''
  presentation.log(
    `${row.project}: ${row.decision.kind}${detail}; declared ${declared}; hosted ${hosted}${remedy}`,
  )
}

async function fillProjectSpacesCommand(
  flags: ProjectFlags,
  presentation: ProjectPresentation,
  dependencies: {
    plan: typeof planProjectSpaceFill
    fill: typeof fillAbsentProjectSettings
  },
): Promise<void> {
  const rows = await dependencies.plan()
  const apply = flags.has('apply')
  const applied = new Set<string>()
  if (apply) {
    for (const row of rows) {
      if (row.decision.kind !== 'fill') continue
      await dependencies.fill({
        name: row.project,
        fill: { settings: { space: row.decision.space } },
      })
      applied.add(row.project)
    }
  }
  if (flags.has('json')) {
    presentation.log(
      JSON.stringify(rows.map((row) => ({ ...row, applied: applied.has(row.project) }))),
    )
  } else {
    for (const row of rows) printProjectSpaceFillRow(row, applied.has(row.project), presentation)
  }
  if (apply && rows.some(({ decision }) => spaceFillNeedsRuling(decision))) {
    presentation.exitCode?.(1)
  }
}

async function retireProjectCommand(
  argv: string[],
  flags: ProjectFlags,
  presentation: ProjectPresentation,
): Promise<void> {
  const name = argv[2]
  if (!name) throw new Error(`${PLATFORM_SLUG} project retire <name> [--undo]`)
  if (flags.has('undo')) {
    await unretireWrittenProject(name)
    presentation.log(`un-retired ${name}`)
    return
  }
  const outcome = await retireWrittenProject(name)
  presentation.log(outcome === 'already-retired' ? `already retired ${name}` : `retired ${name}`)
}

function removedProjectMessage(name: string, removed: boolean, purged: boolean): string {
  if (!removed) return `no project "${name}"`
  return purged
    ? `removed ${name} from this machine's register`
    : `removed ${name} from this machine; the shared project is unchanged`
}

export async function removeProjectCommand(
  name: string,
  options: { purged: boolean },
  presentation: ProjectPresentation,
): Promise<void> {
  const removed = await removeProject(name, { includeRetired: options.purged })
  if (!removed && options.purged)
    throw new Error(
      `project ${name} is not in this machine's register; the purge removed its rows but found no register entry to remove — run \`${PLATFORM_SLUG} project list\` and \`${PLATFORM_SLUG} project list --retired\` to inspect the register`,
    )
  if (!removed && retiredProjectByName(name)) throw new Error(retiredProjectRefusal(name))
  presentation.log(removedProjectMessage(name, removed, options.purged))
}

async function purgeProjectCommand(
  argv: string[],
  flags: ProjectFlags,
  presentation: ProjectPresentation,
): Promise<void> {
  const name = argv[2]
  const confirmation = flags.flag('confirm')
  if (!name || !confirmation)
    throw new Error(`${PLATFORM_SLUG} project purge <name> --confirm <name>`)
  const project = projectRowByName(name)
  if (!project) throw new Error(`no project "${name}"`)
  if (confirmation !== name)
    throw new Error(
      `confirmation guard failed: --confirm must equal ${name}; run \`${PLATFORM_SLUG} project purge ${name} --confirm ${name}\``,
    )
  const refusals = projectLocalPurgeRefusals(project.recordId)
  if (refusals.length)
    throw new Error(`project ${name} has live local work:\n${refusals.join('\n')}`)
  const result = await purgeProjectInHostedRecord(
    { name: project.name, recordId: project.recordId },
    project.settings,
    confirmation,
  )
  if (result.nothingToRemove) {
    presentation.log(
      `the hosted record held nothing for ${name} (${project.recordId}); proceeding with this machine's local stores`,
    )
  } else {
    renderRecordRemovalReport(result.tables, (value) => presentation.log(value))
  }
  renderRecordRemovalReport(purgeLocalProjectRows(project.recordId, project.name), (value) =>
    presentation.log(value),
  )
}

async function fillProjectRecordIdsCommand(
  json: boolean,
  presentation: ProjectPresentation,
): Promise<void> {
  const rows = await fillProjectRecordIds()
  if (json) {
    presentation.log(JSON.stringify(rows))
    return
  }
  for (const row of rows) {
    presentation.log(`filled ${row.name}  ${row.recordId}  ${row.source}`)
  }
  presentation.log(`filled ${rows.length} project record id${rows.length === 1 ? '' : 's'}`)
}

async function pushProjectsCommand(
  json: boolean,
  presentation: ProjectPresentation,
): Promise<void> {
  const names = await pushProjects(await commandSpaceProjects())
  presentation.log(
    json ? JSON.stringify(names) : `pushed ${names.length} project${names.length === 1 ? '' : 's'}`,
  )
}

type ProjectCommandDependencies = {
  requireSpaceMembership(space: string): Promise<unknown>
  planProjectSpaceFill?: typeof planProjectSpaceFill
  fillProjectSpace?: typeof fillAbsentProjectSettings
}

async function dispatchPrimaryProjectCommand(
  sub: string,
  argv: string[],
  flags: ProjectFlags,
  presentation: ProjectPresentation,
  dependencies: ProjectCommandDependencies,
): Promise<boolean> {
  if (sub === 'list') {
    const hosted = await hostedListFromFlags(flags)
    if (hosted) for (const line of hosted) presentation.log(line)
    else await listProjectsCommand(flags, presentation)
  } else if (sub === 'add')
    await addProjectCommand(argv, flags, presentation, dependencies.requireSpaceMembership)
  else if (sub === 'set') await setProjectCommand(argv, flags, presentation)
  else if (sub === 'fill-space')
    await fillProjectSpacesCommand(flags, presentation, {
      plan: dependencies.planProjectSpaceFill ?? planProjectSpaceFill,
      fill: dependencies.fillProjectSpace ?? fillAbsentProjectSettings,
    })
  else if (sub === 'relink') await relinkProjectCommand(argv[2], presentation)
  else if (sub === 'select-profile') await selectProfileCommand(argv, flags, presentation)
  else if (sub === 'purge') await purgeProjectCommand(argv, flags, presentation)
  else return false
  return true
}

const namedOwnerVerbs = new Set([
  'relink',
  'remove',
  'retire',
  'purge',
  'select-profile',
  'migrate-create',
])

export async function projectCommand(
  sub: string,
  argv: string[],
  flags: ProjectFlags,
  presentation: ProjectPresentation,
  dependencies: ProjectCommandDependencies,
): Promise<void> {
  const { has } = flags
  if (requestedSpace() !== undefined && namedOwnerVerbs.has(sub)) {
    const project = argv[2] ? projectRowByName(argv[2]) : null
    await checkCommandProjectSpace(project)
  }

  if (await dispatchPrimaryProjectCommand(sub, argv, flags, presentation, dependencies)) return

  if (sub === 'migrate-create') {
    const name = argv[2]
    if (!name) throw new Error(`${PLATFORM_SLUG} project migrate-create <name> [--apply]`)
    const p = projectByName(name)
    if (!p) throw new Error(`no project "${name}"`)
    const create = p.settings.worktree?.create
    if (create === undefined && p.settings.worktree?.recipe) {
      presentation.log(`${name}: worktree.create is a recipe; nothing to migrate`)
      return
    }
    if (typeof create !== 'string') {
      presentation.log(`${name}: worktree.create is already structured; nothing to migrate`)
      return
    }
    presentation.log(`${name}: before ${JSON.stringify(create)}`)
    const migration = migrateCreate(create)
    if (migration.kind === 'refused') {
      presentation.log(`${name}: ${migration.message}`)
      return
    }
    presentation.log(`${name}: after  ${JSON.stringify(migration.after)}`)
    if (has('apply')) {
      upsertProject({
        ...p,
        settings: {
          ...p.settings,
          worktree: { ...p.settings.worktree!, create: migration.after },
        },
      })
    }
    return
  }

  if (sub === 'remove') {
    const name = argv[2]
    if (!name) throw new Error(`${PLATFORM_SLUG} project remove <name>`)
    await removeProjectCommand(name, { purged: false }, presentation)
    return
  }

  if (sub === 'retire') {
    await retireProjectCommand(argv, flags, presentation)
    return
  }

  if (sub === 'push') {
    await pushProjectsCommand(has('json'), presentation)
    return
  }

  if (sub === 'fill-record-ids') {
    await fillProjectRecordIdsCommand(has('json'), presentation)
    return
  }

  throw new Error(
    `unknown: ${PLATFORM_SLUG} project ${sub}. Try list | add | set | fill-space | remove | retire | purge | push | fill-record-ids`,
  )
}
