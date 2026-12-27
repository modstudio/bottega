// concern: workflow-stage-exit-adapter
/** Gathers existing adapter facts for a change-bound stage exit. */

import type { Database } from 'bun:sqlite'
import type { LifecycleStage } from '../../../shared/lifecycle-stages.ts'
import { targetedTaskBranchPullRequests } from '../branch/merged-pull-request.ts'
import { passingGateForCommit } from '../gate/gate-passed.ts'
import { resolveCommitArgument } from '../git/commit-resolution.ts'
import { lifecycleService } from '../lifecycle/lifecycle-service.ts'
import { isAncestorOrThrow } from '../lineage/lineage-git.ts'
import { type Project, projectByName } from '../project/project-read.ts'
import { resolvePullRequestChange, workflowStageAdmission } from '../pull-request/pr-admission.ts'
import { type RecordApiClient, recordApiClient } from '../record/record-api-client.ts'
import { requireProjectRecordDestination } from '../record/record-project-destination-client.ts'
import { entryClosureAtCommit } from '../release/release-entry-closure.ts'
import { changedPaths, requiredRungDecision } from '../release/release-required.ts'
import { releaseRungProvesCandidateLive } from '../release/release-service.ts'
import { openRunChainRoots } from '../run/question-open.ts'
import { TERMINAL_RUN_STATUS_SET } from '../run/run-status.ts'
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

const unmet = (description: string, remedy: string): StageExitFact => ({
  met: false,
  description,
  remedy,
})
const met = (description: string): StageExitFact => ({ met: true, description, remedy: '' })

export function changeLeaseHeld(
  change: { ownerSession: string | null; leaseUntil: string | null },
  session: string | null,
  now: number,
): boolean {
  return (
    change.ownerSession === session &&
    change.leaseUntil !== null &&
    Date.parse(change.leaseUntil) > now
  )
}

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

export function pullRequestExitMet(state: string | undefined, ciRecorded: boolean): boolean {
  return state === 'OPEN' && ciRecorded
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

function pullRequestFact(
  request: StageExitRequest,
  context: Context,
  commit: string,
): StageExitFact {
  const rows = request.branch
    ? targetedTaskBranchPullRequests(context.project, request.branch).pullRequests
    : []
  const pullRequest = rows.find((row) => row.headRefOid === commit) ?? rows[0]
  const ci = pullRequest
    ? context.database
        .query<{ present: number }, [string, number, string]>(
          `SELECT 1 present FROM pull_request_ci
            WHERE project_record_id=? AND pr_number=? AND head_commit=?
              AND record_kind='attempt' LIMIT 1`,
        )
        .get(context.project.recordId, pullRequest.number, commit)
    : null
  return pullRequestExitMet(pullRequest?.state, ci !== null)
    ? met(`pull request #${pullRequest!.number} is open and CI is recorded`)
    : unmet(
        'the head pull request is not open with CI recorded',
        'open or repair the pull request and record CI, then retry workflow next',
      )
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
  if (request.stage === 'pull request') return pullRequestFact(request, context, commit)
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
