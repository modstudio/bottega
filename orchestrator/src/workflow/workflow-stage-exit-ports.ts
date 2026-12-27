// concern: workflow-stage-exit-adapter
/** Gathers existing adapter facts for a change-bound stage exit. */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LifecycleStage } from '../../../shared/lifecycle-stages.ts'
import type { RefusalRemedy } from '../../../shared/refusal.ts'
import { targetedTaskBranchPullRequests } from '../branch/merged-pull-request.ts'
import {
  type GitHubTokenEnvironment,
  githubTokenEnvironmentForRepository,
} from '../config/github-token.ts'
import { passingGateForCommit } from '../gate/gate-passed.ts'
import { resolveCommitArgument } from '../git/commit-resolution.ts'
import { lifecycleService } from '../lifecycle/lifecycle-service.ts'
import { isAncestorOrThrow } from '../lineage/lineage-git.ts'
import { type Project, projectByName } from '../project/project-read.ts'
import {
  decideMergeProof,
  type MergeProofInput,
  type PullRequestCheck,
} from '../pull-request/merge-decision.ts'
import { mergeProjectConfigurationRefusal } from '../pull-request/merge-project-configuration.ts'
import { collectMergeProofFacts } from '../pull-request/merge-proof-facts.ts'
import { resolvePullRequestChange, workflowStageAdmission } from '../pull-request/pr-admission.ts'
import { pullRequestLandingState } from '../pull-request/pr-merge-landing-state.ts'
import { readPullRequestChecks } from '../pull-request/pull-request-checks.ts'
import { type RecordApiClient, recordApiClient } from '../record/record-api-client.ts'
import { requireProjectRecordDestination } from '../record/record-project-destination-client.ts'
import { entryClosureAtCommit } from '../release/release-entry-closure.ts'
import { changedPaths, requiredRungDecision } from '../release/release-required.ts'
import { releaseRungProvesCandidateLive } from '../release/release-service.ts'
import { openRunChainRoots } from '../run/question-open.ts'
import { TERMINAL_RUN_STATUS_SET } from '../run/run-status.ts'
import { changeLeaseHeld } from './workflow-change-lease.ts'
import { checkoutLanding } from './workflow-checkout-landing.ts'

import { readHubTask } from './workflow-floor-task-read.ts'
import type { StageExitFact } from './workflow-stage-exit.ts'

type StageExitRequest = {
  stage: LifecycleStage
  changeId: string
  project: string
  cursorRecordId: string
  session: string | null
  workflowKey: string
  branch: string | null
  worktree: string | null
}

export type StageExitPorts = { read(request: StageExitRequest): Promise<StageExitFact> }
type Context = {
  database: Database
  project: Project
  binding(): Promise<{
    destination: { destinationSpaceId: string }
    service: ReturnType<typeof lifecycleService>
  }>
}

export type PullRequestExitAdapter = {
  pullRequests(project: Project, branch: string): ReturnType<typeof targetedTaskBranchPullRequests>
  checks(cwd: string, number: number): PullRequestCheck[]
  passingGate(commit: string, cwd: string, database: Database): number | null
  landingState(
    cwd: string,
    headCommit: string,
    landingBranch: string,
  ): { remoteLandingTip: string; mergeBase: string }
}

const productionPullRequestExitAdapter = (
  githubEnvironment: GitHubTokenEnvironment,
): PullRequestExitAdapter => ({
  pullRequests: (project, branch) =>
    targetedTaskBranchPullRequests(project, branch, githubEnvironment),
  checks: (cwd, number) => readPullRequestChecks(cwd, number, githubEnvironment),
  passingGate: (commit, cwd, database) => passingGateForCommit(commit, cwd, database).gateNumber,
  landingState: pullRequestLandingState,
})

const unmet = (description: string, remedy: string): StageExitFact => ({
  met: false,
  description,
  remedy,
})
const met = (description: string): StageExitFact => ({ met: true, description, remedy: '' })

export function resourcesReconciled(
  stage: 'provision' | 'clean',
  resources: readonly { id: string; observed: string | null }[],
  claims: readonly { resourceId: string; clearedAt: string | null }[] = [],
): boolean {
  if (stage === 'provision')
    return resources.length > 0 && resources.every((row) => row.observed === 'present')
  const claimed = new Set(
    claims.filter((claim) => claim.clearedAt === null).map((claim) => claim.resourceId),
  )
  return resources.every((row) => row.observed === 'absent' || claimed.has(row.id))
}

export function implementExitMet(
  runs: readonly { rootId: string; status: string }[],
  openRootIds: ReadonlySet<string>,
): boolean {
  return (
    runs.length > 0 &&
    openRootIds.size === 0 &&
    runs.every((row) => TERMINAL_RUN_STATUS_SET.has(row.status))
  )
}

export function reviewExitMet(decision: { kind: string; complete?: boolean }): boolean {
  return decision.kind === 'measured' && decision.complete === true
}

export function gateExitMet(gateNumber: number | null): boolean {
  return gateNumber !== null
}

function pullRequestProofHolds(proof: ReturnType<typeof decideMergeProof>): boolean {
  return proof.admitted
}

export function landExitMet(
  landedCommit: string | null,
  landingBranch: string | null,
  commitOnLandingBranch: boolean,
): boolean {
  return landedCommit !== null && Boolean(landingBranch) && commitOnLandingBranch
}

export function releaseExitMet(required: readonly string[], proved: ReadonlySet<string>): boolean {
  return required.every((rung) => proved.has(rung))
}

export function updateExitMet(
  landedCommit: string | null,
  checkoutContainsCommit: boolean,
): boolean {
  return landedCommit !== null && checkoutContainsCommit
}

export function closeExitMet(statusCategory: string | null): boolean {
  return statusCategory === 'done'
}

async function openFact(request: StageExitRequest, context: Context): Promise<StageExitFact> {
  const { destination, service } = await context.binding()
  const change = await service.get(request.changeId, destination)
  const held = changeLeaseHeld(change, request.session, Date.now())
  return held
    ? met('the change lease is live for this session')
    : unmet(
        'this session does not hold the change lease',
        `run change show ${request.changeId}, then resume the change`,
      )
}

async function resourceFact(
  request: StageExitRequest,
  context: Context,
  stage: 'provision' | 'clean',
): Promise<StageExitFact> {
  const { destination, service } = await context.binding()
  const resources = await service.resources({ changeId: request.changeId }, destination)
  const claims =
    stage === 'clean'
      ? (
          await Promise.all(
            resources.map((resource) => service.claims({ resourceId: resource.id }, destination)),
          )
        ).flat()
      : []
  const reconciled = resourcesReconciled(stage, resources, claims)
  return reconciled
    ? met(`${stage} resources are reconciled`)
    : unmet(
        `the change has ${stage === 'provision' ? 'unobserved resource intents' : 'resources that remain present'}`,
        `retry the ${stage} step, then workflow next`,
      )
}

async function implementFact(
  request: StageExitRequest,
  database: Database,
): Promise<StageExitFact> {
  const rows = database
    .query<{ rootId: string; status: string }, [string]>(
      `SELECT root.record_id rootId,
              COALESCE((SELECT latest.status FROM run latest
                         WHERE latest.parent_run_record_id=root.record_id
                         ORDER BY latest.turn DESC,latest.number DESC LIMIT 1),root.status) status
         FROM run bound JOIN run root
           ON root.record_id=COALESCE(bound.parent_run_record_id,bound.record_id)
        WHERE bound.cursor_record_id=?
        GROUP BY root.record_id`,
    )
    .all(request.cursorRecordId)
  const open = await openRunChainRoots(
    database,
    rows.map((row) => row.rootId),
  )
  return implementExitMet(rows, open)
    ? met('all bound runs are terminal with no open question')
    : unmet(
        'a bound run is live or has an open question',
        'answer it or resume the run, then retry workflow next',
      )
}

function gateFact(request: StageExitRequest, database: Database, commit: string): StageExitFact {
  const gate = passingGateForCommit(commit, request.worktree!, database)
  return !gateExitMet(gate.gateNumber)
    ? unmet(
        `no passing gate for ${commit}`,
        `run gate run in ${request.worktree}, then workflow next again`,
      )
    : met(`passing gate ${gate.gateNumber} is recorded`)
}

async function reviewFact(
  request: StageExitRequest,
  database: Database,
  commit: string,
): Promise<StageExitFact> {
  const decision = await workflowStageAdmission(
    resolvePullRequestChange(
      request.worktree!,
      commit,
      database,
      undefined,
      request.branch ?? undefined,
    ),
    database,
  )
  return reviewExitMet(decision)
    ? met(`review admission holds for ${commit}`)
    : unmet(
        `review admission does not hold for ${commit}`,
        'complete review admission, then retry workflow next',
      )
}

function stageExitProofFact(
  state: string | undefined,
  number: number,
  commit: string,
  input: MergeProofInput,
): StageExitFact {
  if (state !== 'OPEN') {
    return unmet(
      `pull request #${number} is ${state ?? 'missing'}, not open at ${commit}`,
      `run gh pr reopen ${number}, then retry workflow next`,
    )
  }
  const proof = decideMergeProof(input)
  if (pullRequestProofHolds(proof)) {
    return met(`pull request #${number} is open and merge proof holds for ${commit}`)
  }
  if (proof.admitted) throw new Error('an admitted pull request proof was not accepted')
  let remedy = 'synchronize the branch tree to the pull request head, then retry workflow next'
  if (input.currentHeadCommit === input.headCommit) {
    if (input.kind === 'required-checks') {
      remedy = `make every named check pass on ${commit}, then retry workflow next`
    } else if (!input.gate.recorded) {
      remedy = `run ${PLATFORM_SLUG} gate run in the branch's tree, then retry workflow next`
    } else {
      remedy = `bring the branch up to origin/${input.landingBranch}, run ${PLATFORM_SLUG} gate run in the branch's tree, then retry workflow next`
    }
  }
  return unmet(proof.condition, remedy)
}

function configurationRemedy(remedy: RefusalRemedy | undefined): string {
  if (!remedy) throw new Error('merge project configuration refusal has no remedy')
  return remedy.kind === 'command' ? remedy.argv.join(' ') : remedy.text
}

export function pullRequestFact(
  request: StageExitRequest,
  context: Context,
  commit: string,
  adapter: PullRequestExitAdapter,
): StageExitFact {
  const landingBranch = context.project.settings.trunk?.trim()
  const release = context.project.settings.release
  if (!landingBranch || !release) {
    const refusal = mergeProjectConfigurationRefusal(context.project.name)
    return unmet(refusal.condition, configurationRemedy(refusal.remedies[0]))
  }
  const rows = request.branch
    ? adapter.pullRequests(context.project, request.branch).pullRequests
    : []
  const pullRequest = rows.find((row) => row.headRefOid === commit) ?? rows[0]
  if (!pullRequest) {
    return unmet(
      `no pull request is recorded for ${request.branch ?? 'the change branch'} at ${commit}`,
      'open the pull request, then retry workflow next',
    )
  }
  const proof = collectMergeProofFacts(
    {
      number: pullRequest.number,
      headCommit: commit,
      landingBranch,
      requiredChecks: release.requiredChecks,
      mergeQueue: release.mergeQueue ?? false,
    },
    {
      checks: (number) => adapter.checks(context.project.path, number),
      currentHeadCommit: () => pullRequest.headRefOid,
      passingGate: (headCommit) =>
        adapter.passingGate(headCommit, request.worktree!, context.database),
      landingState: (headCommit, branch) =>
        adapter.landingState(request.worktree!, headCommit, branch),
    },
  )
  return stageExitProofFact(pullRequest.state, pullRequest.number, commit, proof)
}

function landFact(request: StageExitRequest, context: Context): StageExitFact {
  const landedCommit = checkoutLanding(request.project, request.branch, context.database).commit
  const landing = context.project.settings.trunk?.trim()
  const onLanding = Boolean(
    landedCommit &&
      landing &&
      request.worktree &&
      isAncestorOrThrow(request.worktree, landedCommit, `origin/${landing}`),
  )
  return landExitMet(landedCommit, landing ?? null, onLanding)
    ? met(`${landedCommit} is merged on ${landing}`)
    : unmet(
        'no merge proof is on the landing branch',
        'retry or compensate the merge step, then workflow next',
      )
}

function releaseFact(request: StageExitRequest, context: Context): StageExitFact {
  const mergeCommit = checkoutLanding(request.project, request.branch, context.database).commit
  if (!mergeCommit)
    return unmet(
      'the change has no merge commit for release proof',
      'complete or compensate landing, then retry workflow next',
    )
  const decision = requiredRungDecision(
    context.project,
    () => changedPaths(context.project, mergeCommit),
    (entries) => entryClosureAtCommit(context.project, mergeCommit, entries),
  )
  if (!decision.decided)
    return unmet(
      `required release rungs could not be established: ${decision.error}`,
      'repair the release declaration, then retry workflow next',
    )
  const proved = new Set(
    decision.required.filter((rung) =>
      releaseRungProvesCandidateLive(request.project, rung, mergeCommit, context.database),
    ),
  )
  const missing = decision.required.filter((rung) => !proved.has(rung))
  return releaseExitMet(decision.required, proved)
    ? met(`every required or reached release rung proves ${mergeCommit} live`)
    : unmet(
        `release rungs lack live proof for ${mergeCommit}: ${missing.join(', ')}`,
        'retry each named release rung, then workflow next',
      )
}

function updateFact(request: StageExitRequest, context: Context): StageExitFact {
  const mergeCommit = checkoutLanding(request.project, request.branch, context.database).commit
  if (!mergeCommit)
    return unmet(
      'the change has no merge commit for update proof',
      'complete or compensate landing, then retry workflow next',
    )
  const containsCommit = isAncestorOrThrow(context.project.path, mergeCommit, 'HEAD')
  return updateExitMet(mergeCommit, containsCommit)
    ? met(`the registered checkout contains ${mergeCommit}`)
    : unmet(
        `the registered checkout does not contain ${mergeCommit}`,
        'run machine update, then retry workflow next',
      )
}

async function closeFact(request: StageExitRequest, project: Project): Promise<StageExitFact> {
  const task = await readHubTask(request.workflowKey, project.path)
  return closeExitMet(task.statusCategory)
    ? met(`${request.workflowKey} is done`)
    : unmet(
        `${request.workflowKey} is not done in its tracker`,
        'close the task in its tracker, then retry workflow next',
      )
}

async function gatherStageExit(
  request: StageExitRequest,
  context: Context,
): Promise<StageExitFact> {
  if (request.stage === 'plan')
    throw new Error('plan exits are decided from the close outputs before fact gathering')
  if (request.stage === 'open') return openFact(request, context)
  if (request.stage === 'provision' || request.stage === 'clean')
    return resourceFact(request, context, request.stage)
  if (request.stage === 'implement') return await implementFact(request, context.database)
  if (request.stage === 'close') return closeFact(request, context.project)
  if (request.stage === 'release') return releaseFact(request, context)
  if (request.stage === 'update') return updateFact(request, context)
  const commit = request.worktree ? resolveCommitArgument(request.worktree, 'HEAD') : null
  if (!commit || !request.worktree)
    return unmet(
      'the change has no resolved worktree head',
      `run change show ${request.changeId}, then resume the change`,
    )
  if (request.stage === 'gate') return gateFact(request, context.database, commit)
  if (request.stage === 'review') return reviewFact(request, context.database, commit)
  if (request.stage === 'pull request') {
    const githubEnvironment = await githubTokenEnvironmentForRepository(
      context.project.path,
      context.project,
    )
    return pullRequestFact(
      request,
      context,
      commit,
      productionPullRequestExitAdapter(githubEnvironment),
    )
  }
  if (request.stage === 'land') return landFact(request, context)
  throw new Error(`unhandled lifecycle stage ${request.stage}`)
}

export function productionWorkflowStageExitPorts(
  projectName: string,
  database: Database,
  client: RecordApiClient = recordApiClient(),
): StageExitPorts {
  const project = projectByName(projectName, database)
  if (!project) throw new Error(`project ${projectName} is not registered`)
  const binding = async () => ({
    destination: {
      destinationSpaceId: await requireProjectRecordDestination(
        project.name,
        project.settings,
        client,
      ),
    },
    service: lifecycleService(client),
  })
  return { read: (request) => gatherStageExit(request, { database, project, binding }) }
}
