// concern: dispatch-commands
/** Knows dispatch command preflight and run dispatch. Must not know transports, routing by value, worktrees, the CLI, or reviews. */
import { existsSync } from 'node:fs'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  mechanicallyEnforcedChecks,
  resolveMechanicalChecks,
} from '../enforcement/enforcement-resolution.ts'
import { isReaderJob, job, resolveJobTimeoutMs } from '../jobs/jobs.ts'
import { resolveLens } from '../lens/lenses.ts'
import { attachesExistingTree } from '../lifecycle/tree-creation-admission.ts'
import type { McpRequest } from '../mcp/mcp-preflight.ts'
import {
  type Project,
  projectAt,
  projectByName,
  projectRepositoryRefusal,
  projects,
  retiredProjectAt,
  retiredProjectByName,
  retiredProjectRefusal,
} from '../project/projects.ts'
import type { ReviewRole } from '../review/review-role.ts'
import type { ResolvedReviewTarget } from '../review/review-target.ts'
import type { DetachSpec } from '../route/failover.ts'
import { preflight, resolvedFindingsLens } from './dispatch-preflight.ts'
import { executionRequirementRefusal } from './execution-requirement.ts'
import {
  checkKeyedRunCursorAdmission,
  keyedCursorOption,
  type OpenKeyedRunCursors,
  type PassUnboundRun,
} from './keyed-run-cursor-admission.ts'
import { decideProbeLaunchOverrides } from './probe-launch-overrides.ts'
import { type ReviewLensPackInputs, reviewLensPrompt } from './review-lens-prompt.ts'
import type { ReviewFindingMemory } from './review-memory.ts'
import { checkTaskKeyAdmission, type TaskKeyLookup } from './task-key-admission.ts'

type TransportName = 'cli' | 'acp'

export function genericLensProfileNotices(
  resolved: NonNullable<ReturnType<typeof resolveLens>> | null,
  stack: string | null,
): string[] {
  if (!resolved) return []
  const profileName = stack ?? '<project-stack>'
  return resolved.profiles
    .filter((profile) => profile.source === 'generic')
    .map(
      (profile) =>
        `! lens ${resolved.id} uses generic ${profile.axis} body; write the stack profile with: ` +
        `${PLATFORM_SLUG} review lens profile set ${resolved.id} --axis ${profile.axis} --name ${profileName} ` +
        '--body-file <path> --enabled true --reason <reason>',
    )
}

export function lensDispatchNotices(input: {
  jobName: string
  lens: string | undefined
  resolved: ReturnType<typeof resolveLens>
  stack: string | null
}): string[] {
  if (input.lens && !input.resolved && input.jobName !== 'review-lens-inline') {
    return [
      `! lens ${input.lens} has no catalogue row and runs with the caller's prompt only; ` +
        `${PLATFORM_SLUG} review lens list shows the catalogue`,
    ]
  }
  return genericLensProfileNotices(input.resolved, input.stack)
}

function reportLensDispatchNotices(input: {
  jobName: string
  lens: string | undefined
  project: string | null
  stack: string | null
  report: (...values: unknown[]) => void
}): void {
  const resolved = input.lens ? resolveLens(input.lens, input.project) : null
  for (const notice of lensDispatchNotices({ ...input, resolved })) input.report(notice)
}

function reportDefaultSeed(
  requested: string | undefined,
  effective: string | undefined,
  porcelain: boolean,
  report: (...values: unknown[]) => void,
): void {
  if (!porcelain && requested === undefined && effective !== undefined) {
    report(`! using tracked recipe default seed ${JSON.stringify(effective)}`)
  }
}

function projectMechanicalChecks(project: Project | null) {
  if (!project) return []
  return mechanicallyEnforcedChecks(
    resolveMechanicalChecks({ stack: project.stack, settings: project.settings }),
  )
}

function lensPromptFor(
  project: Project | null,
  findings: boolean | undefined,
  lensId: string | undefined,
  supplied: string,
  earlierRejections: ReturnType<DispatchPresentation['earlierReviewRejections']>,
  packInputs?: ReviewLensPackInputs,
): string {
  return reviewLensPrompt({
    lens: resolvedFindingsLens(findings, lensId, project?.name ?? null),
    mechanicallyEnforced: projectMechanicalChecks(project),
    earlierRejections,
    supplied,
    packInputs,
  })
}

async function compose(
  presentation: Pick<DispatchPresentation, 'earlierReviewRejections'>,
  project: Project | null,
  requested: ReturnType<typeof job>,
  lens: string | undefined,
  cwd: string,
  explicitReviewBranch: string | null,
  supplied: string,
  packInputs?: ReviewLensPackInputs,
): Promise<string> {
  const earlier =
    requested.findings && project
      ? presentation.earlierReviewRejections(project.name, cwd, explicitReviewBranch)
      : { project: project?.name ?? '', branch: null, branchLineage: [], rows: [] }
  return lensPromptFor(project, requested.findings, lens, supplied, earlier, packInputs)
}

type DispatchOptions = {
  agent: string | undefined
  agentExplicit: boolean
  transport: TransportName
  transportExplicit: boolean
  transportPinSource?: 'explicit' | 'environment'
  avoid: string[]
  distinctModels: string[]
  mcp: McpRequest | undefined
  agentHarness: string | null
}
type DispatchFlags = {
  has(name: string): boolean
  flag(name: string): string | undefined
  values(name: string): string[]
}
type ChangeTaskKeyLookup = (project: string, change: string) => Promise<string>
type DispatchPresentation = {
  usage(): never
  doUsage(): never
  error(...values: unknown[]): void
  readPrompt(): Promise<string>
  validateSchema(path: string): unknown
  warnCallerDrift(cwd: string, baseRef?: string): void
  warnTaskBranchBypass(cwd: string, key: string | null, base: string | undefined): void
  resolveTaskBranchForDispatch(
    cwd: string,
    key: string,
    branch: string | undefined,
    report: boolean,
    base?: string,
  ): Promise<NonNullable<DetachSpec['resolvedTaskBranch']> | null>
  checkoutHasUncommittedWork(cwd: string): boolean
  resolveBase(cwd: string, base: string): string
  isWorktreeRelativeRef(ref: string): boolean
  implicitReviewWarning(cwd: string): string
  resolveReviewTarget(
    jobName: string,
    cwd: string,
    reviewRef?: string,
    carry?: boolean,
    launchKey?: string,
  ): ResolvedReviewTarget | null
  checkProjectSpace?(project: Project | null): Promise<void>
  resolveCallerCheckout(
    cwd?: string,
    repo?: string,
  ): {
    callerCwd: string
    launchCwd: string
    notice: string | null
  }
  admitTree?(input: {
    writesJob: boolean
    attaches: boolean
    project: Project | null
    key: string | null
    base?: string
    continueBranch?: string
  }): Promise<DetachSpec['verifiedTreeDestination']>
  resolveDispatchOptions(jobName: string): Promise<DispatchOptions>
  harnessCursorAdapter(): {
    harnessSession: string | null
    passUnbound: PassUnboundRun
    readOpenCursors: OpenKeyedRunCursors
    flowsOn?: (project: string) => boolean
    openExplore?: (project: string, session: string) => ReturnType<OpenKeyedRunCursors>
  }
  lookupTaskKey: TaskKeyLookup
  lookupChangeTaskKey: ChangeTaskKeyLookup
  conflictingChangeTaskKeyRefusal(change: string, changeKey: string, key: string): string
  recordRunWarning(runId: string, warning: string): void
  earlierReviewRejections(
    project: string,
    cwd: string,
    explicitBranch: string | null,
  ): ReviewFindingMemory
  reviewLensInputs(
    project: Project,
    key: string | undefined,
    lens: string | undefined,
  ): Promise<ReviewLensPackInputs>
  detach(
    jobName: string,
    prompt: string,
    waitForCapacityBeforeDetach: boolean,
    spec: DetachSpec,
  ): Promise<string>
  follow(id: string, quiet: boolean): Promise<unknown>
  runNumber(id: string): number
  detachedResult(id: string, json: boolean): void
}

export async function taskKeyForDispatch(
  input: { project: string | null; key: string | undefined; change: string | undefined },
  lookup: ChangeTaskKeyLookup,
  conflictRefusal: (change: string, changeKey: string, key: string) => string,
): Promise<string | undefined> {
  if (!input.change) return input.key
  if (!input.project) {
    throw new Error(`--change requires a registered project; pass --repo <name> and retry`)
  }
  const changeKey = await lookup(input.project, input.change)
  if (input.key && input.key !== changeKey) {
    throw new Error(conflictRefusal(input.change, changeKey, input.key))
  }
  return changeKey
}

function flagsWithTaskKey(flags: DispatchFlags, key: string | undefined): DispatchFlags {
  return {
    has: (name) => (name === 'key' ? key !== undefined : flags.has(name)),
    flag: (name) => (name === 'key' ? key : flags.flag(name)),
    values: flags.values,
  }
}

async function prepareDispatchContext(
  flags: DispatchFlags,
  presentation: DispatchPresentation,
  requested: ReturnType<typeof job>,
) {
  const requestedCwd = existingRequestedCwd(flags.flag('cwd'))
  const explicitRepo = flags.flag('repo')
  const { callerCwd, launchCwd, notice } = presentation.resolveCallerCheckout(
    requestedCwd,
    explicitRepo,
  )
  reportCallerCheckoutNotice(notice, flags.has('porcelain'), presentation.error)
  const project = assertDispatchableProject(
    explicitRepo,
    callerCwd,
    Boolean(requestedCwd),
    Boolean(requested.needs.writesRepo),
  )
  await presentation.checkProjectSpace?.(project)
  const projectName = project?.name ?? null
  const unregisteredWritingCwd = requestedCwd && !project && requested.needs.writesRepo
  const key = await taskKeyForDispatch(
    {
      project: projectName,
      key: flags.flag('key'),
      change: unregisteredWritingCwd ? undefined : flags.flag('change'),
    },
    presentation.lookupChangeTaskKey,
    presentation.conflictingChangeTaskKeyRefusal,
  )
  const resolvedFlags = flagsWithTaskKey(flags, key)
  return {
    callerCwd,
    launchCwd,
    explicitRepo,
    requestedCwd,
    project,
    projectName,
    resolvedFlags,
  }
}

async function keyedRunCursorWarningForDispatch(input: {
  key: string | undefined
  project: string | null
  bindingPresent: boolean
  writesRepo: boolean
  cursor?: number
  adapter: DispatchPresentation['harnessCursorAdapter']
}) {
  const { harnessSession, passUnbound, readOpenCursors, flowsOn, openExplore } = input.adapter()
  const trial = Boolean(input.project && flowsOn?.(input.project))
  const read = async (session: string) => {
    const held = await readOpenCursors(session)
    if (held.length || !trial || input.key || input.writesRepo || input.cursor !== undefined)
      return held
    return openExplore && input.project ? openExplore(input.project, session) : held
  }
  const decision = await checkKeyedRunCursorAdmission(
    {
      turn: 'start',
      flowsOn: trial,
      key: input.key,
      project: input.project,
      bindingPresent: input.bindingPresent,
      writesRepo: input.writesRepo,
      harnessSession,
      cursor: input.cursor,
      carriedPass: false,
    },
    read,
    passUnbound,
  )
  if (decision.kind === 'refuse') throw new Error(decision.message)
  return {
    warning: decision.kind === 'allow-with-override' ? decision.warning : null,
    binding: decision.kind === 'allow' ? decision.binding : undefined,
  }
}

async function cursorWarningFor(
  flags: DispatchFlags,
  presentation: DispatchPresentation,
  binding: { cursorRecordId: string; stepSlug: string } | undefined,
  project: string | null,
  writesRepo: boolean,
) {
  return keyedRunCursorWarningForDispatch({
    key: flags.flag('key'),
    project,
    bindingPresent: Boolean(binding),
    writesRepo,
    cursor: keyedCursorOption(flags.flag('cursor')),
    adapter: presentation.harnessCursorAdapter,
  })
}

async function cursorForDispatch(
  flags: DispatchFlags,
  presentation: DispatchPresentation,
  binding: { cursorRecordId: string; stepSlug: string } | undefined,
  project: string | null,
  writesRepo: boolean,
) {
  const admission = await cursorWarningFor(flags, presentation, binding, project, writesRepo)
  return {
    warning: admission.warning,
    binding: binding ?? admission.binding,
    specFromWorkflowStep: binding !== undefined,
  }
}

const cursorForJob = (
  flags: DispatchFlags,
  presentation: DispatchPresentation,
  binding: { cursorRecordId: string; stepSlug: string } | undefined,
  project: string | null,
  requested: ReturnType<typeof job>,
) => cursorForDispatch(flags, presentation, binding, project, Boolean(requested.needs.writesRepo))

const cursorRunOptions = <T extends object>(
  cursor: Awaited<ReturnType<typeof cursorForJob>>,
  options: T,
) => ({
  ...options,
  binding: cursor.binding,
  specFromWorkflowStep: cursor.specFromWorkflowStep,
})

export async function composeDispatchPrompt(input: {
  presentation: Pick<
    DispatchPresentation,
    'readPrompt' | 'earlierReviewRejections' | 'reviewLensInputs'
  >
  project: Project | null
  requested: ReturnType<typeof job>
  lens: string | undefined
  cwd: string
  reviewBranch: string | null
  key?: string
}): Promise<{ prompt: string; lensInputs?: ReviewLensPackInputs }> {
  const spec = await input.presentation.readPrompt()
  const lensInputs =
    input.requested.findings && input.project
      ? await input.presentation.reviewLensInputs(input.project, input.key, input.lens)
      : undefined
  const prompt = await compose(
    input.presentation,
    input.project,
    input.requested,
    input.lens,
    input.cwd,
    input.reviewBranch,
    spec,
    lensInputs,
  )
  return { prompt, ...(lensInputs ? { lensInputs } : {}) }
}

function composePromptForDispatch(
  presentation: DispatchPresentation,
  project: Project | null,
  requested: ReturnType<typeof job>,
  lens: string | undefined,
  cwd: string,
  reviewBranch: string | null,
  key?: string,
) {
  return composeDispatchPrompt({
    presentation,
    project,
    requested,
    lens,
    cwd,
    reviewBranch,
    key,
  })
}

function reportGeneralDispatchWarnings(input: {
  porcelain: boolean
  project: string | null
  carries: boolean
  readsRepo: boolean
  checkoutHasUncommittedWork: () => boolean
  error: DispatchPresentation['error']
}): void {
  if (!input.porcelain && !input.project) {
    input.error(
      `! this run will not be attributed to any project; use --repo <name> ` +
        `(registered: ${projectNames()})`,
    )
  }
  if (!input.porcelain && !input.carries && input.readsRepo && input.checkoutHasUncommittedWork()) {
    input.error(
      '! this checkout has uncommitted work that will not be carried into the worker.\n' +
        '  pass --carry to send it with the run.',
    )
  }
}

function validateDetachedPresentation(porcelain: boolean, json: boolean, follow: boolean): void {
  if (!porcelain) return
  if (json || follow)
    throw new Error(`--porcelain cannot be combined with ${json ? '--json' : '--follow'}`)
}

export function reviewRoleForDispatch(
  findings: boolean | undefined,
  supplementary: boolean,
): ReviewRole | undefined {
  if (supplementary && !findings) {
    throw new Error('--supplementary is only valid for findings-producing jobs')
  }
  return supplementary ? 'supplementary' : undefined
}

function requestedJobName(
  argv: string[],
  usage: () => void,
  doUsage: () => void,
): string | undefined {
  const jobName = argv[1]
  if (!jobName) usage()
  if (jobName === '--help' || jobName === '-h') doUsage()
  return jobName
}

export function resolveDispatchBase(
  cwd: string,
  base: string,
  resolve: (cwd: string, base: string) => string,
  isWorktreeRelative: (ref: string) => boolean,
): string {
  const resolved = resolve(cwd, base)
  return isWorktreeRelative(base) ? resolved : base
}

export function validateContinueBranchOptions(
  jobName: string,
  branch: string | undefined,
  base: string | undefined,
  key: string | undefined,
): void {
  if (!branch) return
  if (jobName !== 'implement' && jobName !== 'fix') {
    throw new Error('--continue is only valid for the implement and fix jobs')
  }
  if (base) throw new Error('--continue cannot be combined with --base')
  if (!key) throw new Error('--continue requires --key')
}

function writingBranchOptions(input: {
  jobName: string
  base: string | undefined
  continueBranch: string | undefined
  key: string | undefined
  cwd: string
  presentation: Pick<DispatchPresentation, 'resolveBase' | 'isWorktreeRelativeRef'>
}): string | undefined {
  validateContinueBranchOptions(input.jobName, input.continueBranch, input.base, input.key)
  if (!input.base) return undefined
  if (input.jobName !== 'implement' && input.jobName !== 'fix') {
    throw new Error('--base is only valid for the implement and fix jobs')
  }
  return resolveDispatchBase(
    input.cwd,
    input.base,
    input.presentation.resolveBase,
    input.presentation.isWorktreeRelativeRef,
  )
}

function existingRequestedCwd(value: string | undefined): string | undefined {
  if (value && !existsSync(value)) throw new Error(`--cwd does not exist: ${value}`)
  return value
}

/** Choose the branch whose earlier review rulings belong in this dispatch. */
export function reviewMemoryBranch(
  callerBranch: string | null,
  explicitReviewBranch: string | null,
): string | null {
  return explicitReviewBranch ?? callerBranch
}

export function reviewDetachFields(
  review: string | undefined,
  resolvedReviewTarget: ResolvedReviewTarget | null,
): Pick<DetachSpec, 'review' | 'resolvedReviewTarget'> {
  return { review, resolvedReviewTarget: resolvedReviewTarget ?? undefined }
}

function taskBranchBypassWarningKey(
  base: string | undefined,
  writesRepo: boolean,
  key: string | undefined,
): string | null {
  return base && writesRepo ? (key ?? null) : null
}

async function resolveTaskBranchReuse(
  input: {
    porcelain: boolean
    base: string | undefined
    continueBranch: string | undefined
    writesRepo: boolean
    key: string | undefined
  },
  resolve: (
    key: string,
    branch: string | undefined,
    report: boolean,
    base?: string,
  ) => Promise<NonNullable<DetachSpec['resolvedTaskBranch']> | null>,
): Promise<DetachSpec['resolvedTaskBranch'] | undefined> {
  if (!input.writesRepo || !input.key) return undefined
  const candidate = await resolve(input.key, input.continueBranch, !input.porcelain, input.base)
  return input.base ? undefined : candidate
}

const projectNames = () =>
  projects()
    .map((p) => p.name)
    .join(', ') || '(none)'

function reportCallerCheckoutNotice(
  notice: string | null,
  porcelain: boolean,
  error: (...values: unknown[]) => void,
): void {
  if (!porcelain && notice) error(notice)
}

function assertDispatchableProject(
  explicitRepo: string | undefined,
  callerCwd: string,
  requestedCwd: boolean,
  writesJob: boolean,
): ReturnType<typeof projectAt> {
  const cwdProject = projectAt(callerCwd)
  if (!cwdProject) {
    const retiredHere = retiredProjectAt(callerCwd)
    if (retiredHere) throw new Error(retiredProjectRefusal(retiredHere.name))
    if (requestedCwd) {
      if (writesJob) return null
      throw new Error(`--cwd is not inside a registered project: ${callerCwd}`)
    }
  }
  return explicitRepo ? requireNamedDispatchProject(explicitRepo, writesJob) : cwdProject
}

function requireNamedDispatchProject(repo: string, writesJob: boolean) {
  const project = projectByName(repo)
  if (!project) {
    if (retiredProjectByName(repo)) throw new Error(retiredProjectRefusal(repo))
    if (writesJob) return null
    throw new Error(`unknown repo "${repo}". Registered: ${projectNames()}`)
  }
  const refusal = projectRepositoryRefusal(project)
  if (refusal) throw new Error(refusal)
  return project
}

function prepareDispatchTarget(input: {
  flags: DispatchFlags
  presentation: Pick<
    DispatchPresentation,
    'resolveBase' | 'isWorktreeRelativeRef' | 'resolveReviewTarget'
  >
  jobName: string
  callerCwd: string
  explicitRepo: string | undefined
  callerChoseCwd: boolean
}) {
  const { flag, has } = input.flags
  const reviewRef = flag('review')
  const resolvedReviewTarget = input.presentation.resolveReviewTarget(
    input.jobName,
    input.callerCwd,
    reviewRef,
    has('carry'),
    flag('key'),
  )
  const base = writingBranchOptions({
    jobName: input.jobName,
    continueBranch: flag('continue'),
    base: flag('base'),
    key: flag('key'),
    cwd: input.callerCwd,
    presentation: input.presentation,
  })
  const seed = preflight(
    input.jobName,
    input.callerCwd,
    flag('seed'),
    flag('key'),
    base,
    false,
    false,
    flag('lens'),
    resolvedReviewTarget ? undefined : reviewRef,
    has('carry'),
    input.explicitRepo,
    resolvedReviewTarget !== null,
    input.callerChoseCwd,
  )
  return { base, reviewRef, resolvedReviewTarget, seed }
}

function requiresExecution(
  requested: ReturnType<typeof job>,
  explicit: boolean,
  lens: string | undefined,
  project: string | null,
): boolean {
  if (explicit) return true
  if (!lens || !requested.findings) return false
  return Boolean(resolveLens(lens, project)?.requires_execution)
}

function assertExecutionRequirement(input: {
  requested: ReturnType<typeof job>
  explicit: boolean
  jobName: string
  lens: string | undefined
  project: string | null
}): void {
  const refusal = executionRequirementRefusal({
    declared: requiresExecution(input.requested, input.explicit, input.lens, input.project),
    job: input.jobName,
    lens: input.lens,
    treeKind: input.requested.needs.writesRepo ? 'writer' : 'reader',
  })
  if (refusal) throw new Error(refusal)
}

async function taskKeyWarningForDispatch(
  input: { project: ReturnType<typeof projectAt>; key: string | undefined },
  lookup: TaskKeyLookup,
  warn: (...values: unknown[]) => void,
): Promise<string | null> {
  if (!input.key || !input.project) return null
  const admission = await checkTaskKeyAdmission(
    {
      project: input.project.name,
      key: input.key,
      protocol: input.project.settings.tracker?.protocol ?? '(missing)',
    },
    lookup,
  )
  if (admission.action === 'refuse') throw new Error(admission.message)
  if (admission.warning) warn(admission.warning)
  return admission.warning
}

async function taskWarningFor(
  flags: DispatchFlags,
  presentation: DispatchPresentation,
  project: ReturnType<typeof projectAt>,
): Promise<string | null> {
  return taskKeyWarningForDispatch(
    { project, key: flags.flag('key') },
    presentation.lookupTaskKey,
    presentation.error,
  )
}

function recordDispatchWarnings(
  runId: string,
  warnings: Array<string | null>,
  record: (runId: string, warning: string) => void,
): void {
  for (const warning of warnings) if (warning) record(runId, warning)
}

function detachedRunCollectRemedy(id: string, runNumber: (id: string) => number): string {
  const number = runNumber(id)
  return `detached as run ${number}: ${PLATFORM_SLUG} run wait ${number}, then ${PLATFORM_SLUG} run result ${number}`
}

function probeLaunchOverrides(flags: DispatchFlags, resolved: DispatchOptions, findings: boolean) {
  const decision = decideProbeLaunchOverrides({
    probe: flags.has('probe'),
    contextLimit: flags.flag('probe-context-limit'),
    readerSuites: flags.has('probe-reader-suites'),
    agentHarness: resolved.agentHarness,
    findings,
  })
  if (!decision.accepted) throw new Error(decision.refusal)
  return decision
}

function validatedTimeoutMinutes(
  flags: DispatchFlags,
  requested: ReturnType<typeof job>,
): number | undefined {
  const raw = flags.flag('timeout')
  const minutes = raw === undefined ? undefined : Number(raw)
  if (minutes !== undefined) resolveJobTimeoutMs(requested, 1, minutes)
  return minutes
}

function validatedDeliverables(values: string[], jobName: string): string[] {
  if (values.length && !isReaderJob(jobName)) {
    throw new Error('--deliverable is only valid for diagnose, understand, and file-question')
  }
  return values
}

async function prepareDispatchAdmission(
  flags: DispatchFlags,
  presentation: DispatchPresentation,
  requested: ReturnType<typeof job>,
  porcelain: boolean,
  binding?: { cursorRecordId: string; stepSlug: string },
) {
  const context = await prepareDispatchContext(flags, presentation, requested)
  const flag = context.resolvedFlags.flag
  const resolvedTaskBranch = await resolveTaskBranchReuse(
    {
      porcelain,
      base: flag('base'),
      continueBranch: flag('continue'),
      writesRepo: Boolean(requested.needs.writesRepo && context.project),
      key: flag('key'),
    },
    (key, branch, report, base) =>
      presentation.resolveTaskBranchForDispatch(context.callerCwd, key, branch, report, base),
  )
  const admitCursor = () =>
    cursorForJob(context.resolvedFlags, presentation, binding, context.projectName, requested)
  const tasklessWriter = requested.needs.writesRepo && context.project && !flag('key')
  const earlyCursor = tasklessWriter ? await admitCursor() : undefined
  const verifiedTreeDestination = await presentation.admitTree?.({
    writesJob: Boolean(requested.needs.writesRepo),
    attaches: attachesExistingTree(undefined, resolvedTaskBranch?.worktree),
    project: context.project,
    key: flag('key') ?? null,
    base: flag('base'),
    continueBranch: flag('continue'),
  })
  const cursor = earlyCursor ?? (await admitCursor())
  return { context, resolvedTaskBranch, verifiedTreeDestination, cursor }
}

export async function dispatchCommand(
  argv: string[],
  flags: DispatchFlags,
  presentation: DispatchPresentation,
  binding?: { cursorRecordId: string; stepSlug: string },
): Promise<void> {
  const { has, values } = flags
  const {
    usage,
    doUsage,
    error,
    validateSchema,
    warnCallerDrift,
    warnTaskBranchBypass,
    checkoutHasUncommittedWork,
    implicitReviewWarning,
    resolveDispatchOptions,
    recordRunWarning,
    detach,
  } = presentation
  const jobName = requestedJobName(argv, usage, doUsage)
  if (!jobName) return
  const [porcelain, json] = [has('porcelain'), has('json')]
  validateDetachedPresentation(porcelain, json, has('follow'))
  const requested = job(jobName),
    resolved = await resolveDispatchOptions(jobName)
  const reviewRole = reviewRoleForDispatch(requested.findings, has('supplementary'))
  const { agent, agentExplicit, transport, transportExplicit, avoid, distinctModels } = resolved
  const probeOverrides = probeLaunchOverrides(flags, resolved, Boolean(requested.findings))
  const { context, resolvedTaskBranch, verifiedTreeDestination, cursor } =
    await prepareDispatchAdmission(flags, presentation, requested, porcelain, binding)
  const flag = context.resolvedFlags.flag
  const taskKeyWarning = await taskWarningFor(context.resolvedFlags, presentation, context.project)
  const lens = flag('lens')
  reportLensDispatchNotices({
    jobName,
    lens,
    project: context.projectName,
    stack: context.project?.stack ?? null,
    report: error,
  })
  assertExecutionRequirement({
    requested,
    explicit: has('requires-execution'),
    jobName,
    lens,
    project: context.projectName,
  })
  // Check project-required inputs before reading the prompt so a missing key does not pay for stdin.
  const { base, reviewRef, resolvedReviewTarget, seed } = prepareDispatchTarget({
    flags: context.resolvedFlags,
    presentation,
    jobName,
    callerCwd: context.callerCwd,
    explicitRepo: context.explicitRepo,
    callerChoseCwd: Boolean(context.requestedCwd),
  })
  reportDefaultSeed(flag('seed'), seed, porcelain, error)
  if (requested.needs.readsRepo) warnCallerDrift(context.callerCwd, base)
  warnTaskBranchBypass(
    context.callerCwd,
    taskBranchBypassWarningKey(base, Boolean(requested.needs.writesRepo), flag('key')),
    base,
  )
  if (requested.findings && requested.needs.readsRepo && !reviewRef) {
    error(`! ${implicitReviewWarning(context.callerCwd)}`)
  }
  const schema = flag('schema')
  // An unpinned run may route to Codex, so its schema has to be suitable
  // before detach() claims a row. An explicitly pinned non-Codex agent keeps
  // its own schema dialect and reads the caller's original file unchanged.
  if (schema && (!flag('agent') || flag('agent') === 'codex')) validateSchema(schema)
  const deliverables = validatedDeliverables(values('deliverable'), jobName)
  const timeoutMinutes = validatedTimeoutMinutes(flags, requested)
  reportGeneralDispatchWarnings({
    porcelain,
    project: context.projectName,
    carries: has('carry'),
    readsRepo: Boolean(requested.needs.readsRepo),
    checkoutHasUncommittedWork: () => checkoutHasUncommittedWork(context.callerCwd),
    error,
  })
  const { prompt, lensInputs } = await composePromptForDispatch(
    presentation,
    context.project,
    requested,
    lens,
    context.callerCwd,
    resolvedReviewTarget?.branch ?? null,
    flag('key'),
  )
  // A fan-out cannot be run synchronously, and that is not a caller's problem
  // to solve.
  //
  // Seven review lenses is the NORMAL shape of a review here, and each takes
  // about six minutes. Run in the foreground they outlive an agent harness's
  // command timeout and the whole process group is killed; detached by the
  // caller they die with the wrapper shell, because a spawned agent has no
  // way to outlive the shell that started it. Both were tried, in a real
  // review, and both lost the work.
  //
  /**
   * EVERY JOB DETACHES BY DEFAULT.
   *
   * In the seven days through 2026-09-02, 59 foreground runs died as
   * "interrupted, exit 143, empty output" when the caller's shell was killed:
   * 24 review-lens, 24 understand, 6 file-question, and 5 other runs. Only 2
   * were writing jobs, which already detached by default. The same deaths
   * left another 35 runs stale. Claude's harness bounds foreground commands
   * at 120 or 600 seconds, while review-lens allows 30 minutes and cannot fit
   * inside that shell; one affected session had to relaunch it with its own
   * backgrounding.
   *
   * `--follow` keeps the existing foreground experience for someone who
   * wants to watch: the run still detaches underneath, and this process waits.
   */
  const detachByDefault = !has('follow')
  const detachedPresentation = has('detach') || detachByDefault
  const id = await detach(jobName, prompt, !detachedPresentation, {
    ...cursorRunOptions(
      cursor,
      detachedPresentation ? { agent, agentExplicit } : { agent, agentExplicit, schema, lens },
    ),
    ...(detachedPresentation ? { schema, noWaitCapacity: has('no-wait-capacity') } : {}),
    label: flag('label'),
    lens,
    reviewRole,
    mcp: resolved.mcp,
    model: flag('model'),
    probe: has('probe'),
    probeContextLimit: probeOverrides.contextLimit,
    probeReaderSuites: probeOverrides.readerSuites,
    seed,
    key: flag('key'),
    repo: context.projectName ?? undefined,
    base,
    avoid,
    distinctModels,
    ...(transportExplicit ? { transport, transportPinSource: resolved.transportPinSource } : {}),
    noFailover: has('no-failover'),
    carry: has('carry'),
    ...reviewDetachFields(reviewRef, resolvedReviewTarget),
    cwd: context.callerCwd,
    launchCwd: context.launchCwd,
    deliverables,
    timeoutMinutes,
    resolvedTaskBranch,
    continueBranch: flag('continue'),
    ...(verifiedTreeDestination ? { verifiedTreeDestination } : {}),
    lensInputs,
  })
  recordDispatchWarnings(id, [taskKeyWarning, cursor.warning], recordRunWarning)
  await presentDispatchResult({
    id,
    jobName,
    presentation,
    detachedPresentation,
    detachByDefault,
    explicitlyDetached: has('detach'),
    quiet: has('quiet'),
    porcelain,
    json,
  })
}

async function presentDispatchResult(input: {
  id: string
  jobName: string
  presentation: DispatchPresentation
  detachedPresentation: boolean
  detachByDefault: boolean
  explicitlyDetached: boolean
  quiet: boolean
  porcelain: boolean
  json: boolean
}) {
  const {
    id,
    jobName,
    presentation,
    detachedPresentation,
    detachByDefault,
    explicitlyDetached,
    quiet,
    porcelain,
    json,
  } = input
  const { error, follow } = presentation
  if (detachedPresentation) {
    presentation.detachedResult(id, json)
    if (!quiet && !porcelain) {
      error(detachedRunCollectRemedy(id, presentation.runNumber))
    }
    if (detachByDefault && !explicitlyDetached && !quiet && !porcelain) {
      error(
        `\n— ${jobName} detached by default; collect it when it finishes.` +
          `\n  ${PLATFORM_SLUG} run wait ${presentation.runNumber(id)}      then:  ${PLATFORM_SLUG} run result ${presentation.runNumber(id)}` +
          `\n  ${PLATFORM_SLUG} question inbox          if it stops to ask` +
          `\n  --follow            to watch it here instead`,
      )
    }
    return
  }

  await follow(id, quiet)
}
