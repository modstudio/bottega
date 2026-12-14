import { mkdirSync } from 'node:fs'
import { basename } from 'node:path'
import { newRecordId } from '../../../shared/record-id.ts'
import { requireAgent } from '../agent/agent-registry.ts'
import { minimumCliVersionRefusal } from '../agent/agents.ts'
import { ensureLocalHealth, tryWake } from '../agent/model-host.ts'
import { applyOpenRouterBudgetToAuthFailure } from '../agent/openrouter-auth-failure.ts'
import { checkOpenRouterKeyBudget } from '../agent/openrouter-key-budget.ts'
import { providerCredentialRoutingAt } from '../agent/provider-credential-routing.ts'
import { workerHarnessName } from '../agent/worker-launch-env.ts'
import type { AskLoopback } from '../ask/ask.ts'
import { compilePack, recordPack } from '../canon/canon.ts'
import type { ConfinementEvent, FreezeFailure } from '../confinement/confinement.ts'
import { bindCodexMcpToolInstruction } from '../contract/codex-mcp-tool.ts'
import {
  NO_REPO_PREAMBLE,
  type realQuestions,
  repositoryReaderPreamble,
  resolveReplyDialect,
  type WorkerReply,
  workerPreamble,
} from '../contract/contract.ts'
import { db, sessionId, writableDb, writeTransaction } from '../database/db.ts'
import {
  assertMigrationDispatchAllowed,
  assertMigrationDispatchAllowedAndRecord,
  recordMigrationDispatchRefusal,
} from '../database/migration-drain.ts'
import { preflight } from '../dispatch/dispatch-preflight.ts'
import type { StreamEvent } from '../events.ts'
import { type classify, notify } from '../failure/failure.ts'
import { job } from '../jobs/jobs.ts'
import {
  canonSourceFor,
  canonSourceInstruction,
  requiredMcpServer,
  storedMcpRequest,
} from '../mcp/mcp-preflight.ts'
import { namesSeenAt, probeMcpServer, storedMcpProbe } from '../mcp/mcp-probe.ts'
import { type McpRelayLoopback, startMcpRelayLoopback } from '../mcp/mcp-relay.ts'
import type { OutcomeStatus } from '../outcome.ts'
import type { RunResourceObserver } from '../process-resource-sampler.ts'
import { projectAt, projectByName, projectsIncludingRetired, stackAt } from '../project/projects.ts'
import { machineId } from '../record/machine-identity.ts'
import { startedByUserIdForRun } from '../record/record-attribution.ts'
import { teardownTerminalRunResources } from '../resources/resource-ownership.ts'
import {
  CALIBRATION_SUFFIX_RESERVE_BYTES,
  reviewCalibration as calibrateReview,
  calibrationLine,
} from '../review/review-calibration.ts'
import * as rt from '../review/review-target.ts'
import { pick } from '../route/route.ts'
import { runningRunCountForHarness } from '../route/running-runs.ts'
import { runTemporaryDirectory as tempDir } from '../run-owned-paths.ts'
import {
  type CodexMcpCatalogue,
  codexMcpSetupHeader,
  codexProjectServersFromSelection,
} from '../sandbox/codex-mcp-scope.ts'
import { decideCodexSandbox } from '../sandbox/codex-sandbox.ts'
import {
  isWritingAcpRun,
  removeNewSandboxHomeAfterFailure,
  resetSandbox,
  sandboxReasonPrefix,
  selectReadonlySandbox,
  selectReadonlySandboxKind,
  srtLauncher,
} from '../sandbox/sandbox.ts'
import { EMPTY_QUOTA_READINGS } from '../transport/quota-readings.ts'
import {
  assertAcpReady,
  EMPTY_VENDOR_USAGE,
  selectAgentForTransport,
} from '../transport/transport.ts'
import { resolveNewTreeBase } from '../worktree/trunk-base-choice.ts'
import { toolFor } from '../worktree/worktree-preflight.ts'
import { sha } from './prompt-sha.ts'
import { assertAcpPolicyAllowed } from './run-acp-policy.ts'
import * as acpWriter from './run-acp-writer.ts'
import { capacityStartupFailure, selectAgentWithCapacityEvents } from './run-agent-capacity.ts'
import { pruneRuns, RUNS_DIR, unclaimedPaths } from './run-artifacts.ts'
import { resolveRunBase, shouldResolveRunBase } from './run-base-resolution.ts'
import { prepareRunBoard as board } from './run-board-prompt.ts'
import { claimRun } from './run-claim.ts'
import { inheritedRunBinding } from './run-claim-inheritance.ts'
import { closeRun } from './run-close.ts'
import { acquireRunCloseOutLeaseHandle } from './run-close-out-lease-handle.ts'
import * as runConfinement from './run-confinement.ts'
import { runDispatchPrompt } from './run-dispatch-prompt.ts'
import { prepareRunDispatchRulings } from './run-dispatch-rulings.ts'
import { runEvidence } from './run-evidence-context.ts'
import { HARNESS_AGENT, intendedExecutor } from './run-executor.ts'
import { installRunGateFacts } from './run-gate-facts.ts'
import { assertConfiguredGitGuard, workerGitConfigEnvironment as git } from './run-git-guard.ts'
import * as harness from './run-harness-launch.ts'
import { inheritedRunDispatch } from './run-inherited-dispatch.ts'
import { decideRunLaunch, resolveRunTransport, runTransportPin } from './run-launch.ts'
import { prepareRunLaunchEnvironment } from './run-launch-environment.ts'
import type { acquireRunLease } from './run-lease.ts'
import { runLive } from './run-live.ts'
import * as mcpAttachment from './run-mcp-attachment.ts'
import { finalWorkerMcpRuling } from './run-mcp-attachment-record.ts'
import { enforceRunMcpGrammar } from './run-mcp-grammar.ts'
import {
  mergeLaunchMcpScopeLines,
  projectSelectionForLaunch,
  relayProjectMcpSelection,
  workerMcpLaunchScope,
} from './run-mcp-launch-scope.ts'
import { prepareRunMcpPreflight, selectAgentAndPreflightMcp } from './run-mcp-main-stack.ts'
import type { RunOptions } from './run-options.ts'
import {
  bindReviewInstructions,
  checksReviewedCommit,
  operatorKnowledgeSection,
} from './run-pack-prompt.ts'
import { carriedRefusalFailure, refuseUnstartedRun } from './run-prelaunch-refusal.ts'
import {
  prepareRunProbeLaunch,
  probeReaderFindings,
  reportProbeOverrides,
} from './run-probe-launch.ts'
import { completeRunStartup } from './run-process.ts'
import { runProjectAttribution } from './run-project-attribution.ts'
import { readOnlyBaseProjectPath, repoOf } from './run-project-context.ts'
import { recordRunPrompt } from './run-prompt-record.ts'
import { runInfrastructurePrompt } from './run-readonly-infrastructure.ts'
import {
  prepareRecordedWorkerHome,
  recordLegacySandboxHome,
  requiredRecordedRunLease,
} from './run-resource-step-recording.ts'
import { rootRunRecordId } from './run-root-record.ts'
import { routedPromptBytes, routedPromptText } from './run-routing-input.ts'
import { recordRunSandboxSelection } from './run-sandbox-recording.ts'
import * as runMigration from './run-schema-reload-cause.ts'
import {
  enforceRunStartupRefusal,
  recordNeverStartedRunFailure,
  recordRunStartupFailure,
} from './run-startup-failure.ts'
import { type RenewTaskClaim, renewStartedClaim } from './run-task-claim-renewal.ts'
import { admitNewRunReference } from './run-task-reference.ts'
import type { TerminalInput } from './run-terminal.ts'
import { finishRunWithFallback } from './run-terminal-fallback.ts'
import { resolveRunBound } from './run-timeout.ts'
import type { RunResult } from './run-types.ts'
import * as workerHome from './run-worker-home.ts'
import {
  recordSharedGitConfigSnapshotFailure,
  snapshotWritingRunSharedGitConfig,
} from './shared-git-config.ts'

type RunDependencies = { renewTaskClaim?: RenewTaskClaim }

// biome-ignore lint/complexity/noExcessiveLinesPerFunction: the lifecycle coordinator keeps one terminal ownership boundary
export async function run(
  opts: RunOptions,
  dependencies: RunDependencies = {},
): Promise<RunResult> {
  writableDb()
  assertMigrationDispatchAllowedAndRecord(db(), opts.resume !== undefined)
  runMigration.enableRunSchemaReload(opts.reserveId)
  const startedByUserId = await startedByUserIdForRun(opts.reserveId !== undefined)
  const requestedJob = job(opts.job)
  const { harness: harnessDelegation, mcpRequest } = harness.harnessDispatch(
    requestedJob.needs,
    opts.mcp,
  )
  const { resume, declaredDeliverables, timeoutMinutes } = inheritedRunDispatch(opts)
  const [writesJob, repoJob] = [!!requestedJob.needs.writesRepo, !!requestedJob.needs.readsRepo]
  const requestedTransport = resolveRunTransport(opts)
  const callerCwd = opts.cwd ?? process.cwd(),
    runProjectName = opts.repo ?? repoOf(callerCwd)
  const reviewTarget =
    opts.resolvedReviewTarget ??
    rt.resolveReviewTarget(opts.job, callerCwd, opts.review, opts.carry, opts.key)
  const seed = preflight(
    opts.job,
    callerCwd,
    opts.seed,
    opts.key,
    opts.base,
    !resume.isFirstTurn,
    opts.reserveId !== undefined,
    opts.lens,
    reviewTarget ? undefined : opts.review,
    opts.carry,
    runProjectName ?? undefined,
    reviewTarget !== null,
  )
  const implicitReview = rt.implicitReviewClaim(callerCwd, !!reviewTarget, !!requestedJob.findings)
  // Programmatic callers also refuse a bad ref before a run row or worktree exists.
  if (opts.base) {
    const internalRepositoryFailover = opts.automaticFailover && requestedJob.needs.readsRepo
    if (opts.job !== 'implement' && opts.job !== 'fix' && !internalRepositoryFailover) {
      throw new Error('--base is only valid for the implement and fix jobs')
    }
  }
  const readOnlyBase =
    repoJob && !writesJob && !opts.resume?.worktree
      ? resolveNewTreeBase({
          cwd: callerCwd,
          ref: opts.resume?.readOnlyBase ?? reviewTarget?.commit ?? opts.base ?? null,
          carry: Boolean(opts.carry),
          automaticFailover: opts.automaticFailover,
          registeredProjectPath: readOnlyBaseProjectPath(runProjectName ?? undefined, callerCwd),
        })
      : null
  if (shouldResolveRunBase(opts.base, readOnlyBase))
    resolveRunBase({
      cwd: callerCwd,
      base: opts.base,
      resumeParent: opts.resume?.parent,
      launchBase: opts.launchBase,
    })
  // Reachability is routing input, not a run outcome. Configuration stays true while a model host
  // is off, causing jobs and failures to be misrouted; this cheap probe replaces a doomed run.
  //
  // Awaited before pick() and cached so a fan-out probes once rather than per run.
  const health = await ensureLocalHealth()
  // Down, so ask it to come back — and then carry on without it.
  //
  // A cold start is 5m42s measured (power-on to `Application startup complete`),
  // which no caller can wait for, so this is fire-and-continue: the packet goes
  // out, THIS job routes to a cloud agent as it would have anyway, and the next
  // one minutes later finds the endpoint up. Nothing is slower than it was; the
  // difference is that the outage now ends by itself.
  //
  // Opt-in via BOTTEGA_MODEL_HOST_WOL_MAC, because the box is shared and powering on
  // somebody else's machine is not a default worth assuming.
  if (!health.ok) {
    const woken = tryWake()
    if (woken.sent) {
      notify('waking the local box', `${woken.detail}. Serving again in ~6 minutes.`)
    }
  }
  /**
   * A writing job carries its role contract, and carries it HERE.
   *
   * The caller's prompt is stored unwrapped at prompt_path so `bottega run retry` can
   * re-send it and wrap once. The bound text — preamble plus prompt — is what
   * the agent is actually sent, hashed and routed, and is written beside it as
   * `bound-prompt.txt`. Wrapping it further down would send a payload the database
   * no longer described.
   *
   * Whether a contract is required is derived from `writesRepo`: changing
   * files is where guessing becomes costly. Its role prose is selected by job,
   * because `land` deliberately permits the one commit that the ordinary
   * implementation contract forbids.
   */
  // A RESUMED turn does not repeat the full preamble. The worker is still inside
  // the conversation that carried it, so re-sending all of it would spend tokens
  // restating rules the agent is already operating under. A short reminder puts
  // the original plan back in view without storing another copy on every child.
  /**
   * The worker is TOLD about the infrastructure it has, in the project's own words.
   *
   * A worker that does not know it can serve its branch on its own port verifies against another branch's bundle
   * — and that does not fail, it PASSES against the wrong tree. Which is worse
   * than failing, and is exactly the trap these projects wrote their worktree
   * scripts to close.
   */
  /**
   * What the worker is told about its tree — the project's own words where it
   * wrote them, and generated from the recipe where it did not.
   *
   * A project writing its own `notes` knows things bottega cannot. A project
   * that only declared a recipe should still not have to remember to warn a
   * worker never to verify against somebody else's server, so the facts bottega
   * does know are stated on its behalf.
   */
  const readerFindings = probeReaderFindings(opts, requestedJob)
  const infra = runInfrastructurePrompt({
    tool: toolFor(callerCwd),
    callerCwd,
    readsRepo: repoJob,
    writesRepo: writesJob,
    readOnlyBase,
    mainCheckout: projectByName(runProjectName ?? '')?.path ?? callerCwd,
    findings: readerFindings,
  })
  const [originalPrompt, resolvedDialect] = [opts.prompt, resolveReplyDialect(requestedJob)]
  const replySchemaName = opts.schemaPath ? basename(opts.schemaPath) : resolvedDialect.schemaName
  const attribution = runProjectAttribution(runProjectName, opts.projectRecordId)
  let pack: Awaited<ReturnType<typeof compilePack>> | null = null
  if (resume.isFirstTurn) {
    try {
      pack = opts.canonPack ?? (await compilePack({ job: opts.job, cwd: callerCwd }))
      await recordPack(pack)
    } catch (cause) {
      const [message, failedId] = [(cause as Error).message, opts.reserveId ?? newRecordId()]
      if (opts.reserveId) recordRunStartupFailure(failedId, cause)
      else {
        const links = await admitNewRunReference({
          projectName: runProjectName,
          projectRecordId: attribution.namedProjectRecordId,
          key: opts.key ?? null,
          cwd: callerCwd,
          launchCwd: callerCwd,
          probe: Boolean(opts.probe),
        })
        recordNeverStartedRunFailure({
          recordId: failedId,
          error: cause,
          job: opts.job,
          repo: runProjectName,
          projectRecordId: attribution.rowProjectId(links.projectRecordId),
          taskRecordId: links.taskRecordId,
          probe: Boolean(opts.probe),
          cwd: callerCwd,
          promptSha: sha(originalPrompt),
          specSha: sha(originalPrompt),
          promptBytes: Buffer.byteLength(originalPrompt),
          promptHead: originalPrompt.slice(0, 200).replace(/\s+/g, ' '),
          sessionId: opts.ownerSession ?? sessionId(),
          mcp: storedMcpRequest(mcpRequest),
          startedByUserId,
          agentExplicit: Number(Boolean(opts.agentExplicit)),
          executor: intendedExecutor(harnessDelegation),
          binding: inheritedRunBinding(opts.resume?.parent, opts.binding),
        })
      }
      throw Object.assign(new Error(`run ${failedId} could not start: ${message}`), {
        runId: failedId,
      })
    }
  }
  const preparedRulings = await prepareRunDispatchRulings({
    firstTurn: resume.isFirstTurn,
    workspaceSource: resume.workspaceSource,
    parentRunRecordId: opts.resume?.parent ?? null,
    projectName: runProjectName,
    projectRecordId: attribution.namedProjectRecordId,
    key: rt.attributedLaunchKey({ writesJob, key: opts.key, cwd: callerCwd }),
    repoJob,
    callerCwd,
    launchCwd: opts.launchCwd,
    probe: Boolean(opts.probe),
    writesJob,
    spec: originalPrompt,
  })
  let prompt = runDispatchPrompt({
    job: opts.job,
    originalPrompt,
    resumeParent: opts.resume?.kind === 'continue' ? opts.resume.parent : null,
    writesJob,
    preamble: writesJob
      ? workerPreamble(opts.job, harnessDelegation)
      : repoJob
        ? repositoryReaderPreamble(readerFindings)
        : NO_REPO_PREAMBLE,
    infrastructure: infra,
    operatorKnowledge: operatorKnowledgeSection(pack ?? null),
    taskRulings: preparedRulings.section,
    taskText: preparedRulings.taskText,
    carriedAttachments: preparedRulings.carriedAttachments,
  })
  prompt = bindReviewInstructions({
    prompt,
    findings: Boolean(requestedJob.findings),
    firstTurn: resume.isFirstTurn,
    reviewTarget,
    readsRepo: repoJob,
    checkoutCommit: readOnlyBase,
    coverageBase: implicitReview.coverageBase,
    lens: opts.lens,
    repo: runProjectName,
  })
  const evidencePrompt = runEvidence(opts.job, Boolean(requestedJob.findings), declaredDeliverables)
  prompt = routedPromptText(prompt, evidencePrompt.readerInstruction, resume.isFirstTurn)
  const requiresCanonSource = evidencePrompt.requiresCanonSource
  /**
   * The prompt size this run's pick ranks on, kept for the failover pick below.
   *
   * A failover re-dispatches the same prompt through another agent, so it must
   * route on the size the original pick measured rather than on a size taken
   * from the raw spec it re-reads. Measured here, before the bound line is
   * appended, because that is the prompt the pick was given.
   */
  const pickBytes = routedPromptBytes(prompt, replySchemaName, requestedJob, requiresCanonSource)
  const transportPin = runTransportPin(opts.transport, process.env.BOTTEGA_TRANSPORT),
    transportPinFacts = {
      explicitTransport: transportPin.transportPinSource === 'explicit',
      envTransport: transportPin.transportPinSource === 'environment',
    },
    requiredMcp = requiredMcpServer(mcpRequest, callerCwd, runProjectName ?? undefined)
  const { project: runProject, facts: credentialFacts } =
    await providerCredentialRoutingAt(callerCwd)
  const pickSource = () =>
    pick(
      opts.job,
      selectAgentForTransport(requestedTransport, opts.agent),
      pickBytes,
      true,
      stackAt(callerCwd),
      {
        agents: opts.avoid,
        models: opts.distinctModels,
        model: opts.model,
        noWaitCapacity: opts.noWaitCapacity,
        requiredMcp,
        ...transportPin,
        project: runProjectName,
        routed: opts.routedAgent,
        credentialFacts,
      },
      opts.probe,
      opts.lens,
      Math.random,
      { allowHarness: resume.isFirstTurn },
    )
  const selectFirstTurnAgent = () =>
    selectAgentAndPreflightMcp({
      select: () =>
        selectAgentWithCapacityEvents({
          runId: opts.reserveId,
          select: pickSource,
          noWait: opts.noWaitCapacity,
        }),
      mcpRequest,
      cwd: callerCwd,
      job: opts.job,
      projectName: runProjectName ?? undefined,
      preflightedAgent: opts.dispatchMcpPreflightedAgent,
      onFailure: (cause) =>
        recordRunStartupFailure(opts.reserveId, ...capacityStartupFailure(cause, opts.reserveId)),
    })
  const source = resume.isFirstTurn
    ? {
        source: 'pick' as const,
        ...(await selectFirstTurnAgent()),
      }
    : // A resume keeps its already-selected worker and does not make a new delegation decision.
      { source: 'resume' as const, ...opts.resume! }
  const launch = decideRunLaunch({ ...source, ...transportPinFacts })
  const a = launch.agent === HARNESS_AGENT ? harness.harnessAgent() : requireAgent(launch.agent)
  const probeLaunch = prepareRunProbeLaunch(a, opts, requestedJob)
  enforceRunStartupRefusal(opts.reserveId, probeLaunch.refusal)
  const transportName = launch.useRequestedTransport ? requestedTransport : a.defaultTransport
  const writingAcp = isWritingAcpRun(transportName, writesJob)
  const { agent: name, reason } = launch
  prompt = bindCodexMcpToolInstruction(prompt, workerHarnessName(a))
  const codexSandbox = decideCodexSandbox()
  const boundMs = resolveRunBound(requestedJob, a, timeoutMinutes, opts.reserveId)
  if (transportName === 'acp') {
    try {
      assertAcpPolicyAllowed(opts.job, a.name, a, opts.agentExplicit, resume.isFirstTurn)
      assertAcpReady(name, a)
    } catch (e) {
      recordRunStartupFailure(opts.reserveId, e)
      throw e
    }
  }
  prompt = acpWriter.bindContract(prompt, writingAcp)
  if (name === 'codex') enforceRunStartupRefusal(opts.reserveId, minimumCliVersionRefusal(a))
  const { decideMcpLaunchRuling, usesLegacyMcpAttachment: isLegacyMcp } = mcpAttachment
  const mcpLaunchRuling = decideMcpLaunchRuling(mcpRequest, requiredMcp, a, transportPin)
  enforceRunStartupRefusal(opts.reserveId, mcpLaunchRuling.refusalReason)
  if (requestedJob.findings && resume.isFirstTurn) {
    const model = opts.model ?? a.model
    const suffix = calibrationLine(calibrateReview(opts.lens!, name, model, a.baseUrl))
    if (Buffer.byteLength(suffix) > CALIBRATION_SUFFIX_RESERVE_BYTES)
      throw new Error('review calibration line exceeded its reserved routing allowance')
    prompt += `\n\n${suffix}`
  }
  let { deferredCwdMcpPlan, mcpConnection } = prepareRunMcpPreflight({
    mcpRequest,
    callerCwd,
    projectName: runProjectName ?? undefined,
    forbidsRepo: requestedJob.needs.readsRepo === false,
    repoJob,
    discoversMcpFromCwd: a.caps.discoversMcpFromCwd,
    agent: name,
  })
  const attachmentRuling = mcpAttachment.decideMcpAttachment({
    connection: mcpConnection,
    mcpRequest,
    writesJob,
    agentHasMcp: mcpLaunchRuling.agentHasMcp,
  })
  enforceRunStartupRefusal(opts.reserveId, attachmentRuling.refusalReason)
  let { mcpMode, usingMcp } = attachmentRuling
  // Every repository job gets writable scratch; only `writesJob` requests a diff.
  // Minted before the spawn when the agent lets us choose, so the resume handle
  // exists even for a worker that dies mid-turn. codex and qwen name their own
  // and are read back afterwards instead.
  const vendorSession: string | null =
    opts.resume?.kind === 'continue' ? (opts.resume.session ?? null) : (a.mintSession?.() ?? null)
  mkdirSync(RUNS_DIR, { recursive: true })
  pruneRuns(RUNS_DIR)
  /**
   * A RUN FILE IS NAMED BY ITS RUN, never by the clock alone.
   *
   * This was `${Date.now()}-${name}-${opts.job}`, and six review lenses fired
   * concurrently landed three of them inside the same millisecond with the same
   * agent and the same job — so three runs shared one prompt file and one output
   * file. Last write wins, so all three workers read whichever prompt was written
   * last and answered the same question; two of them were scored `none` by the
   * session that caught it, and it only caught it because the content did not
   * match what it had asked for.
   *
   * That is the worst shape a bug can have here: silent, confidently wrong, and
   * worse the more you parallelise — which is exactly the usage we encourage.
   * The run id is unique by construction, so it goes in the name. `claim` is the
   * reserved id for a detached run; a foreground run has none yet, and a random
   * suffix covers it without reintroducing a clock race.
   */
  let { stamp, outPath } = unclaimedPaths(RUNS_DIR, opts.reserveId, name, opts.job)
  const endpoint = await prepareRunLaunchEnvironment(a, runProject)
  const claimedRun = await claimRun({
    opts,
    runsDir: RUNS_DIR,
    stamp,
    name,
    generatedSchema: resolvedDialect.schema,
    originalPrompt,
    prompt,
    callerCwd,
    seed,
    writesJob,
    repoJob,
    runProjectName,
    namedProjectRecordId: attribution.namedProjectRecordId,
    rowProjectId: attribution.rowProjectId,
    reason,
    vendorSession,
    pack,
    mcpRequest,
    transportName,
    a,
    mcpConnection,
    mcpMode,
    declaredDeliverables,
    timeoutMinutes,
    timeoutMs: boundMs,
    forbidsRepo: requestedJob.needs.readsRepo === false,
    reviewTarget,
    implicitReview,
    coverageBase: reviewTarget?.base ?? implicitReview.coverageBase,
    readOnlyBase,
    deferredCwdMcpPlan,
    usingMcp,
    startedByUserId,
    replySchemaName,
    carriedContext: preparedRulings,
    endpointKeySource: endpoint.key.source,
    credential: endpoint.credential,
    precomputedLinks: preparedRulings.links,
    assertDispatchAllowed: () => assertMigrationDispatchAllowed(db(), opts.resume !== undefined),
    recordDispatchRefusal: recordMigrationDispatchRefusal,
  })
  await renewStartedClaim(db(), dependencies.renewTaskClaim, claimedRun)
  let {
    promptPath,
    outputPath: claimedOutputPath,
    originalSchemaPath,
    textReplyContract,
    schemaPath,
    started,
    launchKey,
    runToken,
    claim,
    keepTree,
    scratchDir,
    worktree,
    changes,
    isolatedCwd,
    removeIsolatedCwd,
    provisionedMcpConfig,
    retargetDiagnostic,
    mcpSetupHeader,
    mcpTrustGranted,
    grokMcpEnvironment,
    runtimeDir,
    runtimeDirExisted,
    cwd,
    prompt: claimedBoundPrompt,
    mcpConnection: claimedMcpConnection,
    usingMcp: claimedUsingMcp,
    runProjectRecordId: projectId,
  } = claimedRun
  const localMachineId = machineId()
  const owner = { rootRunId: rootRunRecordId(claim.id), runId: claim.id, projectId }
  runMigration.enableRunSchemaReload(claim.id)
  outPath = claimedOutputPath
  const initialBoard = await board(claimedBoundPrompt, promptPath, claim.id, resume.isFirstTurn)
  prompt = initialBoard.prompt
  ;[mcpConnection, usingMcp] = [claimedMcpConnection, claimedUsingMcp]
  if (name === HARNESS_AGENT)
    return harness.runningResult(claimedRun, reason, writesJob, callerCwd, runProjectName)
  const writableRoots = acpWriter.runRoots(worktree, writesJob, writingAcp, scratchDir, runtimeDir)
  const checkpointContainment = acpWriter.prepareCheckpoint(worktree, writingAcp, runtimeDir)
  const brokerNeedsNetwork = Boolean(runProject?.settings.mainStack?.consumers?.includes('gate'))
  const gitConfigEnvironment = git(worktree, writesJob, requestedJob.name, claim.id)
  const runTemp = workerHome.runTemp(runtimeDir, tempDir(writesJob, runtimeDir, scratchDir))
  const recipeEnvironment = {
    ...workerHome.trackedWorkerEnvironment(repoJob, writesJob, worktree, claim.id),
    ...runTemp.environment,
  }
  assertConfiguredGitGuard(gitConfigEnvironment, writableRoots)
  let [startupComplete, askLoopback]: [boolean, AskLoopback | null] = [false, null]
  let mcpRelay: McpRelayLoopback | null = null
  let relayEnvironment: Record<string, string> = {}
  const mcpLaunch = await workerMcpLaunchScope({
    agent: a,
    transport: transportName,
    usingMcp,
    writesJob,
    hasProjectTree: repoJob,
    callerCwd,
    cwd,
    connection: mcpConnection,
  })
  const mcpServerName = mcpLaunch.serverName
  let sandboxSelection: ReturnType<typeof selectReadonlySandbox>
  let sandboxEnvironment: Record<string, string>, mcpEnvironment: Record<string, string>
  let codexMcpCatalogues: CodexMcpCatalogue[]
  try {
    try {
      const writingAcpAsk = acpWriter.prepareWritingAcpAsk(writingAcp, claim.id, runToken)
      askLoopback = writingAcpAsk.loopback
      const sandboxKind = selectReadonlySandboxKind({
        agent: name,
        readsRepo: repoJob,
        writesRepo: writesJob,
        worktreePresent: Boolean(worktree?.path ?? isolatedCwd),
        projectPresent: Boolean(runProject),
        override: process.env.BOTTEGA_SANDBOX,
        mcp: Boolean(mcpMode),
        writingAcp,
      })
      if (
        sandboxKind.sandbox === 'srt' &&
        mcpLaunch.projectSelection &&
        Object.keys(mcpLaunch.projectSelection.servers).length > 0
      ) {
        const relayed = relayProjectMcpSelection(mcpLaunch.projectSelection)
        mcpRelay = await startMcpRelayLoopback(claim.id, runToken, relayed.hostServers)
        relayEnvironment = { BOTTEGA_MCP_RELAY_URL: mcpRelay.url }
        mcpLaunch.projectSelection = relayed.selection
        mcpLaunch.codex = codexProjectServersFromSelection(
          relayed.selection,
          a.name,
          transportName,
        )
        if (mcpLaunch.grok) mcpLaunch.grok = relayed.selection.servers
      }
      sandboxSelection = selectReadonlySandbox({
        agent: name,
        readsRepo: repoJob,
        writesRepo: writesJob,
        worktree: worktree?.path ?? isolatedCwd,
        runtimeDir,
        scratchDir,
        project: runProject,
        registeredProjects: projectsIncludingRetired(db()),
        override: process.env.BOTTEGA_SANDBOX,
        path: process.env.PATH,
        baseUrl: a.baseUrl,
        mcp: Boolean(mcpMode),
        mcpAllowlist: mcpMode ? mcpLaunch.allowlist : [],
        writingAcp,
        sharedReader: worktree?.sharedReader === true,
        relayAddress: mcpRelay ? new URL(mcpRelay.url).host : undefined,
        ...writingAcpAsk.sandbox,
      })
      const home = await prepareRecordedWorkerHome(db(), {
        ...owner,
        agent: a,
        harness: workerHarnessName(a),
        sandbox: sandboxSelection.sandbox,
        path: runtimeDir,
        runNumber: claim.number,
        runToken,
        environment: {
          ...(await endpoint.resolveEnvironment(gitConfigEnvironment)),
          ...relayEnvironment,
        },
        grokEnvironment: grokMcpEnvironment,
        repoJob,
        writesJob,
        mcpLaunch,
        mcpMode,
        project: runProject,
      })
      ;({ codexMcpCatalogues, environment: mcpEnvironment, sandboxEnvironment } = home)
      await installRunGateFacts(scratchDir, mcpEnvironment, sandboxEnvironment)
    } catch (e) {
      removeNewSandboxHomeAfterFailure(runtimeDir, runtimeDirExisted)
      const why = String((e as Error)?.message ?? e)
      try {
        // A pre-launch refusal carries its own failure kind: the agent never
        // ran, so routing and failover must not read this as 'harness'.
        recordRunStartupFailure(claim.id, e, started, carriedRefusalFailure(e))
      } finally {
        teardownTerminalRunResources(db(), claim.id)
      }
      throw Object.assign(new Error(`run ${claim.id} could not start: ${why}`), { runId: claim.id })
    }
    mcpSetupHeader = codexMcpSetupHeader(mcpSetupHeader, mcpLaunch.codex, codexMcpCatalogues)
    mcpSetupHeader = mergeLaunchMcpScopeLines(
      mcpSetupHeader,
      transportName,
      workerHarnessName(a),
      mcpLaunch,
    )
    writeTransaction(() => {
      recordRunSandboxSelection(db(), claim.id, {
        sandbox: sandboxSelection.sandbox,
        reason: sandboxSelection.reason,
        routeReason: reason,
      })
      recordLegacySandboxHome(db(), {
        ...owner,
        path: runtimeDir,
        repoJob,
        writesJob,
        harness: workerHarnessName(a),
        sandbox: sandboxSelection.sandbox,
      })
    })
    if (sandboxSelection.reason) {
      const header = `${sandboxReasonPrefix(sandboxSelection.sandbox)}: ${sandboxSelection.reason}`
      mcpSetupHeader = mcpSetupHeader ? `${mcpSetupHeader}\n${header}` : header
      console.error(`orch: run ${claim.id} ${header}`)
    }
    reportProbeOverrides(claim.id, probeLaunch.environment, probeLaunch.readerSuites)
    if (mcpMode && mcpServerName && isLegacyMcp(mcpMode, mcpServerName, mcpLaunch.declared)) {
      const probeConfig = mcpLaunch.config[mcpServerName]
      if (probeConfig?.url || probeConfig?.command) {
        try {
          const projectSettings = projectAt(callerCwd)?.settings as
            | { mcp?: { probe_tool?: string } }
            | undefined
          const probeTool = projectSettings?.mcp?.probe_tool ?? null
          const profile = sandboxSelection.profile
          const wrap = profile ? srtLauncher(profile, runTemp.directory) : undefined
          const probe = await probeMcpServer({
            server: mcpServerName,
            config: probeConfig,
            cwd,
            env: mcpEnvironment,
            probeTool,
            wrap,
          })
          // The probe runs only when the required server is in .mcp.json, so the
          // wrong-project question is already answered; the doctor path asks it.
          const probeRuling = mcpAttachment.decideMcpToolProbe(
            probe,
            mcpServerName,
            mcpMode,
            name,
            projectAt(callerCwd)?.name ?? null,
          )
          db()
            .query('UPDATE run SET mcp_probe=?, mcp_connected=?, mcp_error=? WHERE record_id=?')
            .run(
              storedMcpProbe(probe),
              probeRuling.callEvidence.connected,
              probeRuling.callEvidence.error,
              claim.id,
            )
          const grammarFailure = await enforceRunMcpGrammar({
            server: mcpServerName,
            mode: mcpMode,
            probe,
            pattern: a.mcpToolNamePattern,
            runId: claim.id,
            started,
            resetSandbox,
          })
          probeRuling.failedConnection = grammarFailure ?? probeRuling.failedConnection
          if (probeRuling.refusalReason) {
            await refuseUnstartedRun({
              runId: claim.id,
              started,
              why: probeRuling.refusalReason,
              resetSandbox,
            })
          }
          if (probeRuling.failedConnection) {
            mcpConnection = probeRuling.failedConnection
            db()
              .query(`UPDATE run SET mcp_connected=0, mcp_error=? WHERE record_id=?`)
              .run(mcpConnection.error, claim.id)
            usingMcp = false
          }
        } catch (error) {
          if ((error as { runId?: string }).runId === claim.id) throw error
          const why = String((error as Error)?.message ?? error)
          try {
            recordRunStartupFailure(claim.id, error, started)
          } finally {
            try {
              await resetSandbox()
            } finally {
              teardownTerminalRunResources(db(), claim.id)
            }
          }
          throw Object.assign(new Error(`run ${claim.id} could not start: ${why}`), {
            runId: claim.id,
          })
        }
      } else {
        const namesSeen = namesSeenAt(cwd)
        const mismatch = mcpAttachment.decideMcpMirrorMismatch(mcpServerName, namesSeen, mcpMode)
        if (mismatch) {
          mcpConnection = mismatch.connection
          db()
            .query('UPDATE run SET mcp_connected=0, mcp_error=?, mcp_probe=? WHERE record_id=?')
            .run(mismatch.connection.error, storedMcpProbe(mismatch.recorded), claim.id)
          if (mismatch.refusalReason) {
            const why = mismatch.refusalReason
            try {
              recordRunStartupFailure(claim.id, why, started)
            } finally {
              teardownTerminalRunResources(db(), claim.id)
            }
            throw Object.assign(new Error(`run ${claim.id} could not start: ${why}`), {
              runId: claim.id,
            })
          }
          mcpConnection = mismatch.continuedConnection
          usingMcp = false
          db()
            .query('UPDATE run SET mcp_error=? WHERE record_id=?')
            .run(mcpConnection.error, claim.id)
        }
      }
    }
    if (requiresCanonSource) {
      prompt += `\n\n${canonSourceInstruction(canonSourceFor(true, mcpConnection, repoJob))}`
      recordRunPrompt(promptPath, prompt, claim.id)
    }
    startupComplete = completeRunStartup()
  } finally {
    await acpWriter.disposeAskAfterStartup(askLoopback, startupComplete)
    if (!startupComplete) await mcpRelay?.close()
  }
  const sharedGitConfigSnapshot = snapshotWritingRunSharedGitConfig({
    runId: claim.id,
    writesJob,
    worktree: worktree?.path ?? null,
    writableRoots,
  })
  recordSharedGitConfigSnapshotFailure(claim.id, sharedGitConfigSnapshot)
  // Keep this handle visible to signals/finally so a running row can terminate.
  // A full Subprocess would widen the narrowed `p` streams.
  let proc: { pid?: number | null; kill(sig?: number | string): void } | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let checkpointTimer: ReturnType<typeof setInterval> | null = null
  let resourceObserver: RunResourceObserver | null = null
  let [idleUnkillable, toolBurstUnkillable] = [false, false]
  let terminalTreePids: number[] = []
  let terminalTreePgid: number | null = null
  let exitCode = -1
  let output = '',
    vendorTokens: number | null = null,
    callUsage: Awaited<ReturnType<typeof runLive>>['callUsage'] = null,
    costUsd: number | null = null
  let vendorUsage = EMPTY_VENDOR_USAGE
  let quotaReadings = EMPTY_QUOTA_READINGS
  let resolvedSession: string | null = vendorSession
  let effectiveModel: string | null = null
  let contextProfile: Awaited<ReturnType<typeof runLive>>['contextProfile'] = null
  let contract: WorkerReply | null = null
  let contractObjects = 0
  let acceptedQuestions: ReturnType<typeof realQuestions> = []
  let status: OutcomeStatus = 'failed'
  let error: string | null = null
  let failureKind: ReturnType<typeof classify> | null = null
  let billingHoldDetail: string | undefined
  let artifactsPersisted = true,
    workerEvents: StreamEvent[] = []
  let preConfinement: string | null = null
  let vendorTerminatedStream: string | null = null
  const confinementFailures: FreezeFailure[] = []
  let confinementEvent: ConfinementEvent | null = null
  let runLease: ReturnType<typeof acquireRunLease> | null = null
  const { callerCheckout, candidates, beforeFreeze } = runConfinement.freezeBeforeRunCheckouts({
    srtProfile: sandboxSelection.profile,
    agent: name,
    cwd,
    writableRoots,
    tmpDir: process.env.TMPDIR,
    codexSandbox: codexSandbox.sandbox,
    callerCwd,
    isolatedCwd,
    runProject,
    activeWorktree: worktree?.path,
    runProjectName,
  })
  const skipped = [...candidates.failures, ...beforeFreeze.failures]
  const skipLines = runConfinement.confinementSkipLines(skipped)
  for (const line of skipLines) console.error(line)
  if (skipLines.length) {
    mcpSetupHeader = mcpSetupHeader
      ? `${mcpSetupHeader}\n${skipLines.join('\n')}`
      : skipLines.join('\n')
  }
  const watchedCheckouts = beforeFreeze.snapshots
  // The close-out lease covers both terminal recording and closeRun, even when either rejects.
  const releaseCloseOutLease = acquireRunCloseOutLeaseHandle(claim.id, (cause) => {
    error = String((cause as Error).message ?? cause)
    failureKind = 'harness'
  })
  try {
    // biome-ignore lint/complexity/noExcessiveLinesPerFunction: one close-out lease encloses the lifecycle's terminal ownership boundary
    return await (async () => {
      try {
        runLease = requiredRecordedRunLease(db(), {
          ...owner,
          repoJob,
          writesJob,
          failed: (cause) => {
            error = String((cause as Error).message ?? cause)
            failureKind = 'harness'
          },
        })
        ;({
          proc,
          timer,
          checkpointTimer,
          resourceObserver,
          idleUnkillable,
          terminalTreePids,
          terminalTreePgid,
          toolBurstUnkillable,
          exitCode,
          output,
          vendorTokens,
          callUsage,
          costUsd,
          vendorUsage,
          quotaReadings,
          resolvedSession,
          effectiveModel,
          contract,
          contractObjects,
          acceptedQuestions,
          status,
          error,
          failureKind,
          artifactsPersisted,
          preConfinement,
          vendorTerminatedStream,
          askLoopback,
          mcpSetupHeader,
          workerEvents,
          contextProfile,
        } = await runLive({
          repoJob,
          name,
          worktree,
          claim,
          provisionedMcpConfig,
          reviewTarget,
          sandboxSelection,
          runToken,
          transportName,
          a,
          cwd,
          prompt,
          outPath,
          vendorSession,
          schemaPath,
          originalSchemaPath,
          opts,
          sandboxEnvironment,
          writes: repoJob,
          usingMcp,
          mcpServerName,
          codexMcpScope: mcpLaunch.codex,
          projectMcpSelection: projectSelectionForLaunch(usingMcp, mcpLaunch.projectSelection),
          mcpTrustGranted,
          writableRoots,
          gitConfigEnvironment,
          runTemp,
          recipeEnvironment,
          launchEnvironment: { ...mcpEnvironment, ...probeLaunch.environment },
          scratchDir,
          writesJob,
          codexSandbox,
          launchKey,
          requestedJob,
          boundMs,
          started,
          textReplyContract,
          resolvedDialect,
          mcpSetupHeader,
          initialBoardNoticeIds: initialBoard.noticeIds,
          throttleConcurrency: () => runningRunCountForHarness('codex'),
          askLoopback,
          mcpRelay,
          ...acpWriter.lifecycleFacts(writingAcp, checkpointContainment, brokerNeedsNetwork),
        }))
        if (failureKind === 'auth') {
          ;({ failureKind, error, billingHoldDetail } = applyOpenRouterBudgetToAuthFailure(
            failureKind,
            error,
            await checkOpenRouterKeyBudget(endpoint.row, runProject),
          ))
        }
      } finally {
        const mcpRuling = finalWorkerMcpRuling(claim.id, mcpMode, mcpServerName, workerEvents)
        try {
          ;({
            status,
            error,
            failureKind,
            changes,
            output,
            acceptedQuestions,
            confinementEvent,
            preConfinement,
            artifactsPersisted,
          } = await finishRunWithFallback(
            () => ({
              timer,
              checkpointTimer,
              resourceObserver,
              proc,
              askLoopback,
              claim,
              machineId: localMachineId,
              writesJob,
              worktree,
              launchKey,
              renewTaskClaim: dependencies.renewTaskClaim,
              failureKind,
              billingHoldDetail,
              endpointKey: endpoint.key,
              scratchDir,
              gitConfigEnvironment,
              ...acpWriter.lifecycleFacts(writingAcp, checkpointContainment, brokerNeedsNetwork),
              opts,
              watchedCheckouts,
              confinementFailures,
              frozenBefore: beforeFreeze.snapshots,
              callerRemoval: runConfinement.callerRemovalAtRunEnd(db(), callerCheckout, started),
              removeIsolatedCwd,
              changes,
              provisionedMcpConfig,
              started,
              retargetDiagnostic,
              error,
              contract,
              status,
              contractObjects,
              vendorTerminatedStream,
              acceptedQuestions,
              requestedJob,
              checkReviewedCommit: checksReviewedCommit(Boolean(requestedJob.findings), repoJob),
              output,
              confinementEvent,
              parsedReply: resolvedDialect.parse(output).reply as TerminalInput['parsedReply'],
              runProjectName,
              mcpConnection,
              mcpMode,
              declaredDeliverables,
              mcpSetupHeader,
              outPath,
              preConfinement,
              callerCwd,
              promptPath,
              exitCode,
              vendorTokens,
              callUsage,
              costUsd,
              vendorUsage,
              quotaReadings,
              effectiveModel,
              resolvedSession,
              name,
              artifactsPersisted,
              mcpRuling,
              workerEvents,
              contextProfile,
            }),
            {
              runId: claim.id,
              started,
              machineId: localMachineId,
            },
          ))
        } finally {
          runLease?.release()
        }
      }
      return await closeRun({
        failureKind,
        billingHoldDetail,
        endpointKey: endpoint.key,
        name,
        opts,
        pickBytes,
        claim,
        idleUnkillable,
        toolBurstUnkillable,
        status,
        worktree,
        writesJob,
        changes,
        artifactsPersisted,
        terminalTreePids,
        terminalTreePgid,
        callerCwd,
        repoJob,
        declaredDeliverables,
        timeoutMinutes,
        keepTree,
        reason,
        output,
        started,
        exitCode,
        vendorTokens,
        costUsd,
        outPath,
        contract,
        error,
        renewTaskClaim: dependencies.renewTaskClaim,
        run,
      })
    })()
  } finally {
    releaseCloseOutLease()
  }
}
