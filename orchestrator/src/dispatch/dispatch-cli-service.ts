// concern: dispatch-commands
/** Owns dispatch composition across routing, transport, and run-dispatch ports. Must not know CLI grammar. */

import { createHash } from 'node:crypto'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { requestedSpace } from '../../../shared/command-space.ts'
import {
  type MachineLevel,
  readDelegationSettings,
  readMachineValue,
} from '../../../shared/machine-config.ts'
import { refusal, renderRemedyLine } from '../../../shared/refusal.ts'
import { isTrackerProtocol, resolveTrackerAgentActions } from '../../../shared/tracker-actions.ts'
import { AGENTS } from '../agent/agent-registry.ts'
import { type Agent, resumePromptByteLimit } from '../agent/agents.ts'
import { ensureLocalHealth } from '../agent/model-host.ts'
import { providerCredentialRouting } from '../agent/provider-credential-routing.ts'
import { workerHarnessName } from '../agent/worker-launch-env.ts'
import {
  resolveTaskBranch,
  resolveTaskBranchCandidates,
  selectContinuedTaskBranch,
  type TaskBranchLandingRefusal,
  TaskBranchLandingRefusalError,
  taskBranchCandidateNotice,
  taskBranchReuseNotice,
} from '../branch/task-branch.ts'
import { compatibleTaskBranch } from '../branch/task-branch-reuse.ts'
import { flagValue, flagValues, readMessageText } from '../cli/args.ts'
import { doPositionals } from '../commands/do-options.ts'
import { projectRecordIdentityRefusal, runtimeConfigProject } from '../config-store/runtime.ts'
import { readStrictCodexSchema } from '../contract/codex-schema.ts'
import { resolveReplyDialect } from '../contract/contract.ts'
import { db, sessionId } from '../database/db.ts'
import { unavailableStatus } from '../database/review-lens-input-artifact.ts'
import { recordRunWarning } from '../events.ts'
import { newestTurnOutputPath } from '../evidence/evidence-query.ts'
import { branchOf } from '../git/git-environment.ts'
import { delegationMode } from '../jobs/delegation.ts'
import { jobTakesFidelity } from '../jobs/job-fidelity.ts'
import { JOBS, job } from '../jobs/jobs.ts'
import { changeLabel } from '../lifecycle/change-label.ts'
import { lifecycleService } from '../lifecycle/lifecycle-service.ts'
import { admitTreeCreation } from '../lifecycle/tree-creation-admission.ts'
import {
  effectiveMcpRequest,
  type McpRequest,
  parseRequestedMcp,
  requiredMcpServer,
} from '../mcp/mcp-preflight.ts'
import { projectAt, projectByName, stackAt } from '../project/projects.ts'
import { RecordApiRequestError, recordApiClient } from '../record/record-api-client.ts'
import { RefusalError } from '../refusal-error.ts'
import { reviewFindingMemoryRows } from '../review/rejected-finding-memory.ts'
import { reviewLensSelectionReasonForDispatch } from '../review/review-lens-dispatch-reason.ts'
import { reviewLineage } from '../review/review-lineage-store.ts'
import { implicitReviewWarning, resolveReviewTarget } from '../review/review-target.ts'
import {
  REVIEW_COVERAGE,
  REVIEW_LIMITS,
  REVIEW_OVERLAP,
  REVIEW_REPRODUCED,
} from '../review/review-vocabulary.ts'
import { evidenceModelForRun } from '../route/evidence-model.ts'
import type { DetachSpec } from '../route/failover.ts'
import { pick, type RoutedSelection } from '../route/route.ts'
import { pickCommand } from '../route/routing-commands.ts'
import { AgentCapacityError } from '../route/routing-refusal.ts'
import { heldLandingTreeRefusal } from '../run/held-branch-remedy.ts'
import { run } from '../run/run.ts'
import { assertAcpPolicyAllowed } from '../run/run-acp-policy.ts'
import { waitForAgentSelection } from '../run/run-agent-capacity.ts'
import { RUNS_DIR } from '../run/run-artifacts.ts'
import type { RunWorkflowBinding } from '../run/run-claim-inheritance.ts'
import { claimTreePlanForCandidate } from '../run/run-claim-plan.ts'
import { follow as followRun, harnessHandoff, printHarnessHandoff } from '../run/run-control.ts'
import { detach as dispatchDetached } from '../run/run-dispatch.ts'
import { runEvidence } from '../run/run-evidence-context.ts'
import { selectRunFlowWorkspace } from '../run/run-flow-workspace.ts'
import { resolveRunIdentifier } from '../run/run-identifier.ts'
import { boundTaskText, taskTextReadRemedy } from '../run/run-pack-prompt.ts'
import { routedPromptBytes, routedPromptText } from '../run/run-routing-input.ts'
import { renderTaskRulings } from '../run/task-rulings.ts'
import { taskRulingsForDispatch } from '../run/task-rulings-store.ts'
import { refusalScoreGuidanceFromPath } from '../score/refusal-guidance.ts'
import { assertKeylessCursorIdleAdmission } from '../session/keyless-cursor-idle-admission.ts'
import {
  assertAcpReady,
  classifyTransportPin,
  resolveTransportName,
  selectAgentForTransport,
  type TransportName,
} from '../transport/transport.ts'
import { renewTaskClaim } from '../workflow/workflow-task-claim.ts'
import {
  callerDrift,
  checkoutHasUncommittedWork,
  isWorktreeRelativeRef,
  resolveBase,
} from '../worktree/worktree-caller.ts'
import { dispatchCommand, reviewMemoryBranch } from './dispatch-commands.ts'
import { callerCheckoutFacts, installLevelDispatchDecision } from './dispatch-preflight.ts'
import { harnessCursorAdapter } from './keyed-run-cursor-admission-adapter.ts'
import type { ReviewLensPackInputs } from './review-lens-prompt.ts'
import type { ReviewFindingMemory } from './review-memory.ts'
import { lookupProjectTaskKey, readTaskText, type TaskTextRead } from './task-key-lookup.ts'

type Presentation = {
  error(...values: unknown[]): void
  printRunId(id: number): void
  cwd(): string
}

function earlierReviewRejections(
  project: string,
  cwd: string,
  explicitBranch: string | null,
): ReviewFindingMemory {
  const branch = reviewMemoryBranch(branchOf(cwd), explicitBranch)
  return {
    project,
    branch,
    branchLineage: branch ? reviewLineage(db(), project, branch) : [],
    rows: reviewFindingMemoryRows(project),
  }
}

async function lookupTaskKey(project: string, key: string) {
  const registered = projectByName(project)
  if (!registered)
    return {
      state: 'unreachable' as const,
      condition: `project ${project} is not registered`,
    }
  return lookupProjectTaskKey(registered, key)
}

export function unknownLifecycleChangeRefusal(change: string): string {
  return `lifecycle change ${change} was not found; ${renderRemedyLine({ kind: 'command', argv: [PLATFORM_SLUG, 'change', 'show', '<task-key>'] })}`
}

export function conflictingLifecycleChangeRefusal(
  change: string,
  changeKey: string,
  key: string,
): string {
  return `--change ${change} names task ${changeKey}, but --key names task ${key}; ${renderRemedyLine({ kind: 'edit', text: `drop --key, or pass --key ${changeKey}` })}`
}

async function lookupChangeTaskKey(project: string, change: string): Promise<string> {
  const target = await runtimeConfigProject({ project })
  if (!target.id) throw new Error(projectRecordIdentityRefusal(project))
  try {
    const lifecycleChange = await lifecycleService(recordApiClient()).get(change, {
      destinationSpaceId: target.destinationSpaceId,
    })
    if (lifecycleChange.taskKey === null)
      throw new Error(
        `${changeLabel(lifecycleChange)} has no task; run ${PLATFORM_SLUG} workflow task <KEY>`,
      )
    return lifecycleChange.taskKey
  } catch (error) {
    if (error instanceof RecordApiRequestError && error.status === 404) {
      throw new Error(unknownLifecycleChangeRefusal(change))
    }
    throw error
  }
}

async function decisionConformanceRulings(
  project: string,
  task: Extract<TaskTextRead, { available: true }>,
): Promise<Pick<ReviewLensPackInputs, 'rulingsInput' | 'rulings'>> {
  const comments = task.comments.map((comment) => `Task comment: ${comment}`)
  if (task.mirrorUnread) {
    return {
      rulingsInput: unavailableStatus(task.mirrorUnread),
      rulings: [...comments, `Answered questions could not be read: ${task.mirrorUnread}`].join(
        '\n\n',
      ),
    }
  }
  const rulings = [
    renderTaskRulings(
      await taskRulingsForDispatch({
        resume: false,
        project,
        taskRecordId: task.recordId,
      }),
    ),
    ...comments,
  ].filter(Boolean)
  return {
    rulingsInput: 'carried',
    rulings: rulings.length
      ? rulings.join('\n\n')
      : 'No answered questions or task comments were recorded.',
  }
}

async function reviewLensInputs(
  project: NonNullable<ReturnType<typeof projectByName>>,
  key: string | undefined,
  lens: string | undefined,
): Promise<ReviewLensPackInputs> {
  const decisionConformance = lens === 'decision-conformance'
  if (!key) {
    const status = unavailableStatus('no task key was declared')
    return {
      taskTextInput: status,
      rulingsInput: decisionConformance ? status : null,
      taskText: '',
      rulings: '',
    }
  }
  const task = await readTaskText(project, key, { withRecordId: true })
  if (!task.available) {
    const status = unavailableStatus(task.reason)
    return {
      taskTextInput: status,
      rulingsInput: decisionConformance ? status : null,
      taskText: '',
      rulings: '',
    }
  }
  const protocol = project.settings.tracker?.protocol
  const getTool = isTrackerProtocol(protocol)
    ? (resolveTrackerAgentActions(protocol, project.settings.tracker?.actions).get ??
      'tracker get tool')
    : 'tracker get tool'
  const rulingPack = decisionConformance
    ? await decisionConformanceRulings(project.name, task)
    : { rulingsInput: null, rulings: '' }
  const taskText = `${task.key} — ${task.title}${task.body.trim() ? `\n\n${task.body.trim()}` : ''}`
  return {
    taskTextInput: 'carried',
    rulingsInput: rulingPack.rulingsInput,
    taskText: boundTaskText(
      taskText,
      taskTextReadRemedy({
        key: task.key,
        project: project.name,
        getTool,
        hub: protocol === 'hub',
      }),
    ),
    rulings: rulingPack.rulings,
  }
}

type CallerCheckoutDecision = {
  callerCwd: string
  launchCwd: string
  notice: string | null
}

type DispatchLaunchCwdDecision = { checkoutCwd: string; refusal: null } | { refusal: string }

export function dispatchLaunchCwdDecision(input: {
  namedProject: { name: string; path: string } | null
  cwdWasGiven: boolean
  cwd: string
  cwdProject: { name: string } | null
}): DispatchLaunchCwdDecision {
  if (!input.namedProject) return { checkoutCwd: input.cwd, refusal: null }
  if (!input.cwdWasGiven) return { checkoutCwd: input.namedProject.path, refusal: null }
  if (!input.cwdProject || input.cwdProject.name === input.namedProject.name) {
    return { checkoutCwd: input.cwd, refusal: null }
  }
  return {
    refusal:
      `--repo names project ${input.namedProject.name}, but --cwd is inside project ` +
      `${input.cwdProject.name}; drop one of --repo or --cwd, or point --cwd inside ` +
      `project ${input.namedProject.name}`,
  }
}

export function callerCheckoutDecision(input: {
  checkoutCwd: string
  callerChoseCheckout: boolean
  repoRoot: string | null
  registeredProjectPath: string | null
  linkedWorktree: boolean
  borrowedCheckout: boolean
}): CallerCheckoutDecision {
  if (
    input.callerChoseCheckout ||
    input.repoRoot === null ||
    input.registeredProjectPath === null ||
    (!input.linkedWorktree && !input.borrowedCheckout)
  ) {
    return { callerCwd: input.checkoutCwd, launchCwd: input.checkoutCwd, notice: null }
  }
  return {
    callerCwd: input.registeredProjectPath,
    launchCwd: input.checkoutCwd,
    notice:
      `! dispatched from project tree ${input.checkoutCwd}; caller checkout is ` +
      `${input.registeredProjectPath} (pass --cwd to choose a tree)`,
  }
}

export function resolveCallerCheckoutDecision(
  input: {
    shellCwd: string
    explicitCwd: string | null
    namedProject: { name: string; path: string } | null
    cwdProject: { name: string; path: string } | null
  },
  checkoutFactsAt: (cwd: string) => ReturnType<typeof callerCheckoutFacts>,
): CallerCheckoutDecision {
  const selection = dispatchLaunchCwdDecision({
    namedProject: input.namedProject,
    cwdWasGiven: input.explicitCwd !== null,
    cwd: input.explicitCwd ?? input.shellCwd,
    cwdProject: input.cwdProject,
  })
  if (!('checkoutCwd' in selection)) throw new Error(selection.refusal)
  return callerCheckoutDecision({
    checkoutCwd: selection.checkoutCwd,
    callerChoseCheckout: input.explicitCwd !== null || input.namedProject !== null,
    ...checkoutFactsAt(selection.checkoutCwd),
  })
}

function resolveCallerCheckout(
  shellCwd: string,
  explicitCwd?: string,
  explicitRepo?: string,
): CallerCheckoutDecision {
  const selectedCwd = explicitCwd ? realpathSync(explicitCwd) : shellCwd
  return resolveCallerCheckoutDecision(
    {
      shellCwd,
      explicitCwd: explicitCwd !== undefined ? selectedCwd : null,
      namedProject: explicitRepo ? projectByName(explicitRepo) : null,
      cwdProject: explicitCwd ? projectAt(selectedCwd) : null,
    },
    callerCheckoutFacts,
  )
}

async function modelForDistinct(id: string): Promise<string> {
  const { db } = await import('../database/db.ts')
  const until = Date.now() + 5_000
  while (true) {
    const row = db().query('SELECT agent, model, status FROM run WHERE record_id=?').get(id) as {
      agent: string
      model: string | null
      status: string
    } | null
    if (!row) throw new Error(`no run ${id} named by --distinct-from`)
    if (row.model) return evidenceModelForRun({ agent: row.agent, model: row.model }, AGENTS)
    if (row.status !== 'running' || Date.now() >= until)
      throw new Error(`run ${id} recorded no model for --distinct-from to exclude`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

export async function routeConstraints(
  argv: string[],
  agent?: string,
): Promise<{ avoid: string[]; distinctModels: string[] }> {
  const avoid = flagValue(argv, 'avoid')?.split(',').filter(Boolean) ?? []
  for (const name of avoid) if (!AGENTS[name]) throw new Error(`unknown agent "${name}" in --avoid`)
  const ids = agent
    ? []
    : (flagValue(argv, 'distinct-from')?.split(',').filter(Boolean) ?? []).map((id) =>
        resolveRunIdentifier(db(), id),
      )
  if (agent && avoid.includes(agent))
    throw new Error(`--agent ${agent} contradicts --avoid ${agent}`)
  return {
    avoid,
    distinctModels: await Promise.all(ids.map(modelForDistinct)),
  }
}

function warnCallerDrift(
  cwd: string,
  baseRef: string | undefined,
  error: (...values: unknown[]) => void,
): void {
  const drift = callerDrift(cwd, baseRef)
  if (!drift) return
  if (drift.cannotTell) {
    error(`warning: caller drift is unverified: ${drift.cannotTell}`)
    return
  }
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        sessionId() ?? 'no-session',
        realpathSync(cwd),
        drift.callerHead,
        drift.base,
      ]),
    )
    .digest('hex')
  try {
    mkdirSync(join(RUNS_DIR, '.signals'), { recursive: true })
    writeFileSync(join(RUNS_DIR, '.signals', `caller-drift-${key}`), '', {
      flag: 'wx',
    })
  } catch {
    return
  }
  error(
    `! caller checkout HEAD ${drift.callerHead} is behind or diverged from ${drift.baseRef} (${drift.base}).\n  Update the caller checkout; repository runs from it are still dispatched.`,
  )
}

export function taskBranchLandingBypassWarning(
  key: string,
  base: string,
  refusal: TaskBranchLandingRefusal,
): string {
  if (refusal.cause === 'closed-unmerged') {
    return (
      `! task branch for ${key} has closed-unmerged pull request ` +
      `#${refusal.pullRequest}; explicit --base ${base} is used as given`
    )
  }
  return (
    `! task-branch landing check for ${key} did not complete (${refusal.reason}); ` +
    `explicit --base ${base} is used as given`
  )
}

function warnTaskBranchBypass(
  cwd: string,
  key: string | null,
  base: string | undefined,
  error: (...values: unknown[]) => void,
): void {
  if (!key || !base) return
  // Best effort: --base is how a caller escapes an ambiguous or unresolvable
  // task branch, so failing to name the bypassed branch must not refuse it.
  let candidate: ReturnType<typeof resolveTaskBranch>
  try {
    candidate = resolveTaskBranch(cwd, key)
  } catch (cause) {
    if (cause instanceof TaskBranchLandingRefusalError) {
      error(taskBranchLandingBypassWarning(key, base, cause.refusal))
      return
    }
    const reason = String((cause as Error)?.message ?? cause).split('\n', 1)[0]
    error(`! explicit --base bypasses task-branch reuse for ${key}; ${reason}`)
    return
  }
  if (!candidate) return
  error(
    `! explicit --base bypasses task branch ${candidate.branch} at tip ${candidate.tip} ` +
      `(${candidate.commitCount} ${candidate.commitCount === 1 ? 'commit' : 'commits'}); ` +
      `once this run is recorded it supersedes that branch for ${key}.`,
  )
}

function refuseHeldTaskBranchBeforeDetach(
  candidate: NonNullable<ReturnType<typeof resolveTaskBranch>>,
): void {
  claimTreePlanForCandidate({
    candidate,
    forbidsRepo: false,
    repoJob: true,
    hasWorktree: false,
    refusalMessage: heldLandingTreeRefusal,
  })
}

export async function resolveTaskBranchForDispatch(
  cwd: string,
  key: string,
  branch: string | undefined,
  report: boolean,
  error: (...values: unknown[]) => void,
  base?: string,
): Promise<ReturnType<typeof resolveTaskBranch>> {
  if (!branch) {
    const workspace = await selectRunFlowWorkspace({ cwd, key, base })
    if (workspace.kind === 'attach') return workspace.candidate
    if (workspace.kind === 'make' || base !== undefined) return null
  }
  const candidates = resolveTaskBranchCandidates(cwd, key)
  if (!branch) {
    const notice = taskBranchCandidateNotice(candidates)
    if (notice && report) error(notice)
    return null
  }
  const candidate = selectContinuedTaskBranch(candidates, key, branch)
  const compatible = compatibleTaskBranch(cwd, candidate)
  if (!compatible) {
    throw new RefusalError(
      refusal(
        'dispatch.continue-tip-contained',
        `refusing --continue ${branch}: its tip is already contained by the caller checkout`,
        {
          kind: 'edit',
          text: 'run without --continue to start a fresh branch, or continue a branch whose tip the caller checkout does not already contain',
        },
      ),
    )
  }
  refuseHeldTaskBranchBeforeDetach(compatible)
  if (report) error(taskBranchReuseNotice(compatible))
  return compatible
}

const scoreSuffix = (jobName: string) =>
  (jobTakesFidelity(jobName) ? ' [drifted|partial|faithful]' : '') +
  (JOBS[jobName]?.findings
    ? ` [--reproduced ${REVIEW_REPRODUCED.join('|')}] [--coverage ${REVIEW_COVERAGE.join('|')}] [--limits ${REVIEW_LIMITS.join('|')}] [--overlap ${REVIEW_OVERLAP.join('|')}]`
    : '')
const runNumber = (id: string) =>
  (
    db().query('SELECT number FROM run WHERE record_id=?').get(id) as {
      number: number
    }
  ).number
const scoreHint = (id: string, jobName: string, parent: string | null) => {
  const number = runNumber(parent ?? id)
  const refusal = refusalScoreGuidanceFromPath(newestTurnOutputPath(db(), parent ?? id), jobName)
  return (
    `${PLATFORM_SLUG} score ${number} <none|partial|full> [wrong|mixed|right]${scoreSuffix(jobName)} --note "..."` +
    (refusal ? `\n  ${refusal}` : '')
  )
}
const duration = (ms: number | null | undefined) => {
  if (ms == null) return '—'
  const seconds = ms / 1000
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${String(Math.round(seconds % 60)).padStart(2, '0')}s`
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`
}
const argvResumeLimit = (agentName: string) =>
  AGENTS[agentName]?.resumeArgv ? resumePromptByteLimit(AGENTS[agentName]!) : undefined
const selectedAgentOptions = (transport: TransportName, agent: string | undefined) => ({
  agent: selectAgentForTransport(transport, agent),
  agentExplicit: Boolean(agent),
})
export const transportSelection = (
  flag: string | undefined,
  selected: Agent | undefined,
  environment = process.env.BOTTEGA_TRANSPORT,
) => {
  const pin = classifyTransportPin(flag, environment)
  return {
    transport:
      pin.pinnedTransport ??
      selected?.defaultTransport ??
      resolveTransportName(undefined, undefined),
    transportExplicit: Boolean(pin.pinnedTransport),
    transportPinSource: pin.transportPinSource,
  }
}
const detachedMcpConstraints = (
  request: McpRequest | undefined,
  spec: DetachSpec,
  cwd: string,
) => ({
  requiredMcp: requiredMcpServer(request, spec.cwd ?? cwd, spec.repo),
  pinnedTransport: spec.transport,
  transportPinSource: spec.transportPinSource,
})

export type PreDetachSelectionDecision = 'detach-then-wait' | 'foreground-refuse'

export function decidePreDetachSelection(input: {
  selection: 'capacity-wait' | 'hard-refusal'
  noWaitCapacity: boolean
}): PreDetachSelectionDecision {
  if (input.selection === 'capacity-wait' && !input.noWaitCapacity) return 'detach-then-wait'
  return 'foreground-refuse'
}

export async function selectBeforeDetach(
  jobName: string,
  text: string,
  spec: DetachSpec,
  presentation: Pick<Presentation, 'cwd' | 'error'>,
  waitForCapacityBeforeDetach = false,
): Promise<RoutedSelection | undefined> {
  if (spec.resume) return undefined
  const requestedJob = job(jobName)
  const mcpRequest = effectiveMcpRequest(spec.mcp, requestedJob)
  const replySchemaName = spec.schema
    ? basename(spec.schema)
    : resolveReplyDialect(requestedJob).schemaName
  const evidence = runEvidence(jobName, Boolean(requestedJob.findings), spec.deliverables ?? [])
  /**
   * The size this pre-pick ranks on, carried on the routed selection so the
   * run can tell whether its own composed pack landed in the same
   * prompt-size bucket before honoring the pick.
   */
  const prePickBytes = routedPromptBytes(
    routedPromptText(text, evidence.readerInstruction, true),
    replySchemaName,
    requestedJob,
    evidence.requiresCanonSource,
  )
  const routeProject = spec.repo
    ? (projectByName(spec.repo) ?? null)
    : projectAt(spec.cwd ?? presentation.cwd())
  const { facts: credentialFacts } = await providerCredentialRouting(routeProject)
  const select = () =>
    pick(
      jobName,
      spec.agent,
      prePickBytes,
      true,
      stackAt(spec.cwd ?? presentation.cwd()),
      {
        agents: spec.avoid,
        models: spec.distinctModels,
        model: spec.model,
        noWaitCapacity: spec.noWaitCapacity,
        ...detachedMcpConstraints(mcpRequest, spec, presentation.cwd()),
        project: spec.repo ?? null,
        credentialFacts,
      },
      spec.probe,
      spec.lens,
    )
  if (waitForCapacityBeforeDetach) {
    const selection = await waitForAgentSelection({
      select,
      noWait: spec.noWaitCapacity,
      onWait: () => presentation.error('waiting for capacity'),
    })
    return selection && { ...selection, promptBytes: prePickBytes }
  }
  try {
    return { ...select(), promptBytes: prePickBytes }
  } catch (error) {
    const selection = error instanceof AgentCapacityError ? 'capacity-wait' : 'hard-refusal'
    const decision = decidePreDetachSelection({
      selection,
      noWaitCapacity: Boolean(spec.noWaitCapacity),
    })
    if (decision === 'detach-then-wait') return undefined
    throw error
  }
}

export function detachSpecWithRoutedSelection(
  spec: DetachSpec,
  selected: RoutedSelection | undefined,
): DetachSpec {
  return selected && !spec.agent ? { ...spec, routedAgent: selected } : spec
}

function commandDetacher(presentation: Presentation) {
  return async (
    jobName: string,
    text: string,
    waitForCapacityBeforeDetach: boolean,
    spec: DetachSpec,
  ) => {
    return detachRoutedRun(
      jobName,
      text,
      spec,
      presentation.cwd(),
      undefined,
      waitForCapacityBeforeDetach,
      presentation,
    )
  }
}

export async function detachRoutedRun(
  jobName: string,
  text: string,
  spec: DetachSpec,
  cwd: string,
  spawnCoordinator?: Parameters<typeof dispatchDetached>[4],
  waitForCapacityBeforeDetach = false,
  presentation: Pick<Presentation, 'cwd' | 'error'> = { cwd: () => cwd, error: () => {} },
): Promise<string> {
  if (delegationMode(job(jobName).needs, readDelegationSettings()) === 'harness') {
    const result = await run(
      {
        ...spec,
        job: jobName,
        prompt: text,
        agent: 'harness',
        schemaPath: spec.schema,
      },
      { renewTaskClaim },
    )
    return result.record_id
  }
  const selected = await selectBeforeDetach(
    jobName,
    text,
    spec,
    presentation,
    waitForCapacityBeforeDetach,
  )
  const selectionReason = reviewLensSelectionReasonForDispatch({
    jobName,
    lens: spec.lens,
    review: spec.review,
    cwd: spec.cwd ?? cwd,
    repo: spec.repo,
    key: spec.key,
    resolvedReviewTarget: spec.resolvedReviewTarget,
  })
  return dispatchDetached(
    jobName,
    text,
    detachSpecWithRoutedSelection(spec, selected),
    selected?.agent,
    spawnCoordinator,
    undefined,
    { selectionReason },
  )
}

function assertInstallLevelAllowsDispatch(jobName: string): void {
  const level = readMachineValue('machine.level') as MachineLevel
  const decision = installLevelDispatchDecision(level, jobName)
  if (decision.kind === 'refuse') throw new Error(decision.message)
}

async function checkDispatchProjectSpace(project: ReturnType<typeof projectAt>) {
  if (requestedSpace() === undefined) return
  const { localRowCommandSpace } = await import('../record/local-row-command-space.ts')
  const space = await localRowCommandSpace()
  space?.check(project?.recordId ?? null)
}

async function admitDispatchTree(
  input: Parameters<typeof admitTreeCreation>[0] & {
    base?: string
    continueBranch?: string
  },
) {
  if (input.writesJob && !input.attaches && input.project) {
    const flow = await selectRunFlowWorkspace({
      cwd: input.project.path,
      key: input.key,
      base: input.base,
      continued: !!input.continueBranch,
    })
    if (flow.kind !== 'legacy') return undefined
  }
  const decision = await admitTreeCreation(input)
  return decision.kind === 'change' ? decision.destination : undefined
}

export async function doCommand(
  argv: string[],
  presentation: Presentation,
  binding?: RunWorkflowBinding,
): Promise<void> {
  const requestedJob = argv[1]
  if (requestedJob && JOBS[requestedJob]) assertInstallLevelAllowsDispatch(requestedJob)
  const flag = (name: string) => flagValue(argv, name)
  const repo = requestedSpace() === undefined ? undefined : flag('repo')
  const namedProject = repo === undefined ? null : projectByName(repo)
  if (namedProject) await checkDispatchProjectSpace(namedProject)
  await assertKeylessCursorIdleAdmission('run start')
  await ensureLocalHealth()
  const has = (name: string) =>
    argv.includes(`--${name}`) || argv.some((arg) => arg.startsWith(`--${name}=`))
  const values = (name: string) => flagValues(argv, name)
  const prompt = async () =>
    (await readMessageText({
      missing: 'no prompt: pass it as an argument, via --file, or on stdin',
      optional: Boolean(JOBS[argv[1] ?? '']?.findings && flag('lens')),
      sources: { commandFile: flag('file'), positionals: doPositionals(argv) },
    })) ?? ''
  const resolveOptions = async (jobName: string) => {
    const selected = flag('agent') ? AGENTS[flag('agent')!] : undefined
    const transport = transportSelection(flag('transport'), selected)
    if (transport.transport === 'acp') {
      assertAcpPolicyAllowed(jobName, flag('agent'), selected, Boolean(flag('agent')), true)
      assertAcpReady(flag('agent') ?? 'codex', selected)
    }
    return {
      ...selectedAgentOptions(transport.transport, flag('agent')),
      ...transport,
      ...(await routeConstraints(argv, flag('agent'))),
      mcp: parseRequestedMcp(argv),
      agentHarness: selected ? workerHarnessName(selected) : null,
    }
  }
  await dispatchCommand(
    argv,
    { has, flag, values },
    {
      usage: (): never => {
        throw new Error(`${PLATFORM_SLUG} run start <job> [prompt]`)
      },
      doUsage: (): never => {
        throw new Error(`${PLATFORM_SLUG} run start <job> [prompt]`)
      },
      error: presentation.error,
      readPrompt: prompt,
      validateSchema: readStrictCodexSchema,
      warnCallerDrift: (cwd, base) => warnCallerDrift(cwd, base, presentation.error),
      warnTaskBranchBypass: (cwd, key, base) =>
        warnTaskBranchBypass(cwd, key, base, presentation.error),
      resolveTaskBranchForDispatch: (cwd, key, branch, report, base) =>
        resolveTaskBranchForDispatch(cwd, key, branch, report, presentation.error, base),
      checkoutHasUncommittedWork,
      resolveBase,
      isWorktreeRelativeRef,
      implicitReviewWarning,
      resolveReviewTarget,
      checkProjectSpace: async (project) => {
        if (!namedProject || project?.recordId !== namedProject.recordId)
          await checkDispatchProjectSpace(project)
      },
      resolveCallerCheckout: (cwd, repo) => resolveCallerCheckout(presentation.cwd(), cwd, repo),
      resolveDispatchOptions: resolveOptions,
      admitTree: admitDispatchTree,
      harnessCursorAdapter,
      lookupTaskKey,
      lookupChangeTaskKey,
      conflictingChangeTaskKeyRefusal: conflictingLifecycleChangeRefusal,
      recordRunWarning,
      earlierReviewRejections,
      reviewLensInputs,
      detach: commandDetacher(presentation),
      runNumber,
      detachedResult: (id, json) => {
        const handoff = harnessHandoff(db(), id)
        if (handoff) printHarnessHandoff(handoff, json)
        else presentation.printRunId(runNumber(id))
      },
      follow: (id, quiet) => {
        const handoff = harnessHandoff(db(), id)
        if (handoff) {
          printHarnessHandoff(handoff)
          return Promise.resolve()
        }
        return followRun(id, quiet, true, {
          dur: duration,
          scoreHint,
          argvResumeLimit,
          printRunId: (runRecordId) => presentation.printRunId(runNumber(runRecordId)),
        })
      },
    },
    binding,
  )
}

export async function pickPreviewCommand(
  argv: string[],
  presentation: Presentation & { log(value: string): void },
): Promise<void> {
  await ensureLocalHealth()
  const flag = (name: string) => flagValue(argv, name),
    jobName = argv[1]!
  if (job(jobName).needs.readsRepo)
    warnCallerDrift(presentation.cwd(), undefined, presentation.error)
  const transport = resolveTransportName(flag('transport'))
  if (transport === 'acp')
    assertAcpPolicyAllowed(
      jobName,
      flag('agent'),
      flag('agent') ? AGENTS[flag('agent')!] : undefined,
      Boolean(flag('agent')),
      true,
    )
  pickCommand(
    {
      jobName,
      stack: flag('stack') ?? stackAt(presentation.cwd()),
      ...(await routeConstraints(argv, flag('agent'))),
      lens: flag('lens'),
      selectedAgent: selectAgentForTransport(transport, flag('agent')),
    },
    { has: (name) => argv.includes(`--${name}`), flag },
    { log: presentation.log, agents: AGENTS },
  )
}
