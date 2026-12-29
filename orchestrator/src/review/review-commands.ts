// concern: review-commands
/** Knows review command semantics and presentation. Must not know runs, transports, routing by value, the CLI, or worktrees by value. */

import { Database } from 'bun:sqlite'
import { existsSync, readFileSync } from 'node:fs'
import { z } from 'zod'
import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { gitToplevel } from '../../../shared/git.ts'
import { parseReference } from '../../../shared/reference.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { AGENTS, requireAgent } from '../agent/agent-registry.ts'
import { resolveTaskBranch } from '../branch/task-branch.ts'
import { DB_PATH, db } from '../database/db.ts'
import { resolveBase, targetGitEnvironment } from '../git/git-environment.ts'
import { job } from '../jobs/jobs.ts'
import { formatLensProfileSource, resolveLens } from '../lens/lenses.ts'
import { forkPoint } from '../lineage/lineage-git.ts'
import { projectAt, projectByName } from '../project/projects.ts'
import type { LocalRowSpaceFilter } from '../record/local-row-command-space.ts'
import { checkCommandProjectSpace } from '../record/record-command-space.ts'
import { recordReviewFunnelDecision } from '../review-funnel/review-funnel-decision-log.ts'
import { budgetedReviewPlanForResolvedChange } from '../review-funnel/review-funnel-plan-service.ts'
import { reviewFunnelVerdictForChange } from '../review-funnel/review-funnel-verdict-service.ts'
import { checkRunCommandSpace } from '../run/run-command-space.ts'
import { classifyRunIdentifier, resolveRunIdentifier } from '../run/run-identifier.ts'
import { getReview, listReviews, parseReviewOutput, recordReviews } from './review.ts'
import { reviewCalibration, reviewCalibrationFleet } from './review-calibration.ts'
import { reviewCaptureRefusal } from './review-capture-refusal.ts'
import { coverageAudit } from './review-coverage.ts'
import { REVIEW_WINDOW } from './review-evidence-sql.ts'
import { resolveReviewIdentifier } from './review-identifier.ts'
import { reviewPins } from './review-pins.ts'
import { emptyReviewCondition, resolveReviewBase } from './review-target.ts'
import { parseTierRange, resolveTierRange, type TierRangeEndpoint } from './review-tier.ts'
import { completeReview, MIN_REVIEW_TRIAGED, triageFinding } from './review-triage.ts'
import { DISPOSITIONS, type Disposition, REVIEW_SEVERITY } from './review-vocabulary.ts'
import type { ReviewYieldCostContext } from './review-yield.ts'

type ReviewFlags = { has(name: string): boolean; flag(name: string): string | undefined }
type ReviewPresentation = { log(...values: unknown[]): void }
const TIER_RUN_SQL =
  'SELECT repo, job, branch, base_commit, input_tree, head_commit FROM run WHERE record_id=?'

function printReviewFinding(
  finding: ReturnType<typeof getReview>['findings'][number],
  log: (...values: unknown[]) => void,
): void {
  log(
    `finding ${finding.ordinal} ${finding.severity} ${finding.location} disposition=${finding.disposition ?? 'untriaged'} category=${finding.rejection_category ?? '—'}`,
  )
  log(`  evidence: ${finding.evidence}`)
  log(`  correction: ${finding.proposed_correction}`)
  for (const amendment of finding.amendments) {
    log(
      `  amendment ${amendment.at} actor=${amendment.actor_session ?? '—'} ` +
        `disposition=${amendment.old_disposition ?? '—'}->${amendment.new_disposition} ` +
        `category=${amendment.old_rejection_category ?? '—'}->${amendment.new_rejection_category ?? '—'} ` +
        `severity=${amendment.old_triaged_severity ?? '—'}->${amendment.new_triaged_severity ?? '—'}`,
    )
    log(`    reason: ${amendment.reason}`)
  }
}

function resolveTierRangeInRepo(repo: string, from: string, to: string, fromLabel = from) {
  const endpoint = (ref: string, label = ref): TierRangeEndpoint => {
    const peeled = startBoundedSync(
      ['git', 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`],
      { budget: 'git-plumbing', cwd: repo, env: targetGitEnvironment(repo) },
    )
    if (peeled.exitCode === 0) {
      return { ref: label, commit: peeled.stdout.toString().trim(), kind: 'commit' }
    }
    const object = startBoundedSync(['git', 'cat-file', '-t', ref], {
      budget: 'git-plumbing',
      cwd: repo,
      env: targetGitEnvironment(repo),
    })
    if (object.exitCode !== 0) return { ref: label, commit: null, kind: 'unresolvable' }
    const kind = object.stdout.toString().trim()
    return { ref: label, commit: null, kind: kind === 'tree' ? 'tree' : 'other' }
  }
  const fromEndpoint = endpoint(from, fromLabel)
  const toEndpoint = endpoint(to)
  const baseAnswer =
    fromEndpoint.kind === 'commit' && toEndpoint.kind === 'commit'
      ? forkPoint(repo, fromEndpoint.commit!, toEndpoint.commit!)
      : null
  const resolution = resolveTierRange({
    from: fromEndpoint,
    to: toEndpoint,
    mergeBase: baseAnswer?.kind === 'found' ? baseAnswer.commit : null,
  })
  if ('refusal' in resolution) {
    const remedy =
      baseAnswer?.kind === 'cannot-tell'
        ? `; establish it with ${baseAnswer.establishingCommand}`
        : ''
    throw new Error(`${resolution.refusal}${remedy}`)
  }
  return resolution
}

type ResolvedTierTarget = {
  repo: string
  from: string
  to: string
  branch: string
  project: NonNullable<ReturnType<typeof projectAt>>
}

function resolveTierTargetCommit(repo: string, ref: string): string {
  try {
    return resolveBase(repo, ref)
  } catch {
    throw new Error(`cannot resolve review target ${ref} to a commit`)
  }
}

function tierTaskKey(value: string): string | null {
  try {
    const parsed = parseReference(value)
    return parsed.qualifier === null && parsed.value.kind === 'task-key' ? parsed.value.key : null
  } catch {
    return null
  }
}

function resolveTierBranch(repo: string, cwd: string, value: string): string {
  const branchRef = startBoundedSync(
    ['git', 'show-ref', '--verify', '--quiet', `refs/heads/${value}`],
    { budget: 'git-plumbing', cwd: repo, env: targetGitEnvironment(repo) },
  )
  const branch = branchRef.exitCode === 0 ? value : (resolveTaskBranch(cwd, value)?.branch ?? null)
  if (branch) return branch
  const taskKey = tierTaskKey(value)
  if (taskKey) {
    throw new Error(
      `task ${taskKey} has no unlanded branch; pass its branch or run id to \`${PLATFORM_SLUG} review tier\``,
    )
  }
  throw new Error('review tier accepts a branch, task key, run id, or explicit <from>..<to> range')
}

async function resolveTierTarget(value: string, cwd: string): Promise<ResolvedTierTarget> {
  if (classifyRunIdentifier(value)) {
    const runId = resolveRunIdentifier(db(), value)
    await checkRunCommandSpace([runId])
    const row = db().query(TIER_RUN_SQL).get(runId) as {
      repo: string | null
      job: string
      branch: string | null
      base_commit: string | null
      input_tree: string | null
      head_commit: string | null
    } | null
    if (!row) throw new Error(`no run ${runId}`)
    const project = row.repo ? projectByName(row.repo) : null
    if (!project) throw new Error(`run ${runId} has no registered project`)
    // Measure a live writer at its tip; otherwise classify the recorded input tree.
    const writer = (() => {
      try {
        return job(row.job).needs.writesRepo
      } catch {
        return false
      }
    })()
    const branchLive =
      writer &&
      row.branch &&
      startBoundedSync(['git', 'show-ref', '--verify', '--quiet', `refs/heads/${row.branch}`], {
        budget: 'git-plumbing',
        cwd: project.path,
        env: targetGitEnvironment(project.path),
      }).exitCode === 0
    const reviewed = branchLive ? `refs/heads/${row.branch}` : (row.input_tree ?? row.head_commit)
    if (!reviewed) throw new Error(`run ${runId} has no recorded input tree or head commit`)
    const trunk = project.settings.trunk?.trim()
    if (!trunk) throw new Error(`project ${project.name} has no trunk configured`)
    const reviewedTip = branchLive
      ? resolveTierTargetCommit(project.path, reviewed)
      : (row.head_commit ?? reviewed)
    const from = (() => {
      try {
        return resolveReviewBase(project.path, reviewedTip, trunk)
      } catch {
        return null
      }
    })()
    if (!from) {
      throw new Error(
        `cannot find merge-base between reviewed tip ${reviewedTip} and trunk ${trunk}`,
      )
    }
    return {
      repo: project.path,
      from,
      to: branchLive ? reviewedTip : reviewed,
      branch: row.branch ?? reviewedTip,
      project,
    }
  }
  const project = projectAt(cwd)
  if (!project) throw new Error('review tier target is not inside a registered project')
  await checkCommandProjectSpace(project)
  const repo = gitToplevel(cwd)
  if (!repo) {
    throw new Error(
      `cannot resolve the caller's git top-level; run review tier from a git checkout of project ${project.name}`,
    )
  }
  const range = parseTierRange(value)
  if (range && 'refusal' in range) throw new Error(range.refusal)
  if (range) {
    return {
      repo,
      ...resolveTierRangeInRepo(repo, range.from, range.to),
      branch: range.to,
      project,
    }
  }

  const branch = resolveTierBranch(repo, cwd, value)
  const trunk = typeof project.settings.trunk === 'string' ? project.settings.trunk.trim() : ''
  if (!trunk) throw new Error(`project ${project.name} has no trunk configured`)
  const from = resolveReviewBase(repo, branch, trunk)
  if (!from) throw new Error(`cannot find merge-base between branch ${branch} and trunk ${trunk}`)
  const to = resolveTierTargetCommit(repo, branch)
  return {
    repo,
    from,
    to,
    branch,
    project,
  }
}

async function reviewTierOutputForTarget({ repo, from, to, branch, project }: ResolvedTierTarget) {
  const funnelResult = await reviewFunnelVerdictForChange({
    database: db(),
    cwd: repo,
    base: from,
    head: to,
    branch,
    project,
  })
  if (funnelResult.kind === 'empty') {
    const trunk = project.settings.trunk!.trim()
    const condition = emptyReviewCondition(funnelResult.commit, funnelResult.base, branch, trunk)
    throw new Error(
      renderRefusal(
        refusal('review.change-empty', `refused: ${condition}`, {
          kind: 'edit',
          text: `commit the change to ${branch}, then ${PLATFORM_SLUG} review tier ${branch}`,
        }),
      ),
    )
  }
  const { facts: funnelFacts, verdict: funnelVerdict } = funnelResult
  const { output, postFix, reviewPlan, reviewBudget, creditedByArchitectRead } =
    budgetedReviewPlanForResolvedChange({
      database: db(),
      cwd: repo,
      base: from,
      commit: to,
      project,
      branch,
    })
  const round = reviewPlan.round
  try {
    recordReviewFunnelDecision({
      database: db(),
      surface: 'review-tier',
      outcome: 'advice',
      facts: funnelFacts,
      verdict: funnelVerdict,
    })
  } catch (cause) {
    console.error(
      `warning: could not record review-funnel decision for project ${funnelFacts.change.project} ` +
        `patch ${funnelFacts.change.patchId}: ${String(cause)}; ` +
        `${PLATFORM_SLUG} review funnel report will be missing this decision`,
    )
  }
  return {
    ...output,
    lenses: round.lenses,
    secondOpinion: round.secondOpinion,
    lensBases: round.lensBases,
    secondOpinionBasis: round.secondOpinionBasis,
    post_fix: postFix,
    review_budget: reviewBudget,
    credited_by_architect_read: creditedByArchitectRead,
    credited_lens_profiles: creditedByArchitectRead.lenses.map((id) => ({
      id,
      basis: creditedByArchitectRead.lensBases?.[id] ?? null,
      profiles: resolveLens(id, project.name)?.profiles ?? [],
    })),
    lens_profiles: round.lenses.map((id) => ({
      id,
      basis: round.lensBases?.[id] ?? null,
      reason: round.lensReasons?.[id] ?? null,
      profiles: resolveLens(id, project.name)?.profiles ?? [],
    })),
    lensReasons: round.lensReasons,
    funnel_verdict: funnelVerdict,
  }
}

function printReviewRoundStatus(
  output: Awaited<ReturnType<typeof reviewTierOutputForTarget>>,
  log: (...values: unknown[]) => void,
): void {
  if (output.post_fix.kind === 'comparison-failed') {
    log(
      `completed review ${output.post_fix.reviewNumber} fix comparison failed: ${output.post_fix.error}; treating every current changed path as fixed`,
    )
  }
  if (
    !output.lenses.length &&
    !output.secondOpinion &&
    !output.review_budget.currentChangeCounted &&
    !output.review_budget.wouldExceedCeiling
  ) {
    log('no round needed: the architect reads the fix and lands it')
    return
  }
  if (output.post_fix.kind === 'reviewed-tip-unidentified') {
    log(
      `completed review ${output.post_fix.reviewNumber} tip could not be identified from review pins by patch identity; applying the review funnel`,
    )
  }
  if (output.post_fix.kind === 're-lens') {
    printPostFixTriggers(output.post_fix, output.lenses, output.secondOpinion, log)
  }
  log(
    output.review_budget.currentChangeCounted
      ? 'current change is already a counted round; no new round consumed'
      : 'current change would start a new round',
  )
}

function printPostFixTriggers(
  postFix: Extract<
    Awaited<ReturnType<typeof reviewTierOutputForTarget>>['post_fix'],
    { kind: 're-lens' }
  >,
  lenses: readonly string[],
  secondOpinion: string | null | undefined,
  log: (...values: unknown[]) => void,
): void {
  if (postFix.tierThreePaths.length) {
    log(
      `tier-3 paths touched since review ${postFix.reviewNumber}: ${postFix.tierThreePaths.join(', ')}`,
    )
  }
  for (const [lens, paths] of Object.entries(postFix.reOwedPathsByLens ?? {})) {
    if (!lenses.includes(lens) && lens !== secondOpinion) continue
    log(`paths reopening lens ${lens} since review ${postFix.reviewNumber}: ${paths.join(', ')}`)
  }
}

function printCeilingArchitectCredit(
  output: Awaited<ReturnType<typeof reviewTierOutputForTarget>>,
  guidance: string | null,
  log: (...values: unknown[]) => void,
): boolean {
  if (!guidance) return false
  log(guidance)
  if (output.post_fix.kind === 're-lens') {
    printPostFixTriggers(
      output.post_fix,
      output.credited_by_architect_read.lenses,
      output.credited_by_architect_read.secondOpinion,
      log,
    )
  }
  for (const lens of output.credited_lens_profiles) {
    const sources = lens.profiles
      .map((profile) => formatLensProfileSource(profile, 'source'))
      .join(', ')
    log(
      `lens ${lens.id}${basisLabel(lens.basis)}${sources ? `  ${sources}` : ''}  credited by architect read`,
    )
  }
  if (output.credited_by_architect_read.secondOpinion) {
    log(
      `second opinion ${output.credited_by_architect_read.secondOpinion}${basisLabel(output.credited_by_architect_read.secondOpinionBasis)} credited by architect read`,
    )
  }
  return true
}

export function printReviewTier(
  output: Awaited<ReturnType<typeof reviewTierOutputForTarget>>,
  json: boolean,
  ceilingGuidance: string | null,
  log: (...values: unknown[]) => void,
): void {
  if (json) {
    log(JSON.stringify(output))
    return
  }
  log(`tier ${output.tier}`)
  log(`risk ${output.risk}`)
  log(`risk map ${output.risk_map}`)
  log(`size ${output.size}`)
  if (output.review_budget.unclassifiableReviewCount > 0) {
    log(
      `rounds at least ${output.review_budget.roundsUsed}/${output.review_budget.ceiling}; ` +
        `round count is unknown for ${output.review_budget.unclassifiableReviewCount} eligible ` +
        `review${output.review_budget.unclassifiableReviewCount === 1 ? '' : 's'} because the task or patch identity is missing`,
    )
  } else {
    log(`rounds ${output.review_budget.roundsUsed}/${output.review_budget.ceiling}`)
  }
  if (
    !printCeilingArchitectCredit(output, ceilingGuidance, log) ||
    output.review_budget.currentChangeCounted
  ) {
    printReviewRoundStatus(output, log)
  }
  for (const lens of output.lens_profiles) {
    const sources = lens.profiles
      .map((profile) => formatLensProfileSource(profile, 'source'))
      .join(', ')
    log(reviewTierLensLine(lens, sources))
  }
  if (output.secondOpinion) {
    log(
      `second opinion ${output.secondOpinion}${basisLabel(output.secondOpinionBasis)}: dispatch this lens a second time on a different model ` +
        `with --distinct-from <the first run of ${output.secondOpinion} on this tip>`,
    )
  }
  for (const lens of output.funnel_verdict.lenses) {
    log(`funnel lens ${lens.lens}: ${lens.status} (${lens.reason})`)
  }
  log(`next ${output.funnel_verdict.next.action}`)
  log(`remedy ${output.funnel_verdict.remedy}`)
  output.reasons.forEach((reason, index) => {
    log(`${reason}${index === 0 ? basisLabel(output.riskBasis) : ''}`)
  })
}

function reviewTierLensLine(
  lens: Awaited<ReturnType<typeof reviewTierOutputForTarget>>['lens_profiles'][number],
  sources: string,
): string {
  if (lens.reason?.startsWith('decision-conformance not admitted:')) return lens.reason
  if (lens.reason === 'tree-mismatch' || lens.reason === 'commit-mismatch') {
    return `${lens.id} owed: ${lens.reason}`
  }
  return `lens ${lens.id}${basisLabel(lens.basis)}${sources ? `  ${sources}` : ''}${reasonLabel(lens.reason)}`
}

const basisLabel = (basis: string | null | undefined): string => (basis ? `  basis: ${basis}` : '')
const reasonLabel = (reason: string | null | undefined): string =>
  reason ? `  reason: ${reason}` : ''

export function listReviewCommand(
  flags: ReviewFlags,
  presentation: ReviewPresentation,
  space?: LocalRowSpaceFilter,
): void {
  const { has, flag } = flags
  const { log } = presentation
  if (has('open') && has('complete'))
    throw new Error('--open and --complete are mutually exclusive')
  const since = flag('since')
  if (since && !z.iso.datetime().safeParse(since).success) {
    throw new Error('--since must be an ISO datetime (for example 2026-01-01T00:00:00Z)')
  }
  const rows = listReviews(
    {
      state: has('open') ? 'open' : has('complete') ? 'complete' : undefined,
      project: flag('project'),
      since,
    },
    undefined,
    space,
  )
  if (has('json')) log(JSON.stringify(rows))
  else if (!rows.length) log('no reviews')
  else {
    log(
      'id  recorded_at               completed  project  branches  tier/risk/size  lenses  findings t/tr/a/m/r/s  coverage',
    )
    for (const row of rows)
      log(
        `${String(row.number).padEnd(3)} ${row.recorded_at.padEnd(25)} ${row.completed_at ? 'yes' : 'no '}        ` +
          `${(row.project ?? '—').padEnd(8)} ${(row.branches.join(',') || '—').padEnd(9)} ` +
          `${`${row.tier ?? '—'}/${row.risk ?? '—'}/${row.size ?? '—'}`.padEnd(14)} ${String(row.lens_count).padEnd(7)} ` +
          `${row.findings.total}/${row.findings.triaged}/${row.findings.accepted}/${row.findings.modified}/${row.findings.rejected}/${row.findings.skipped}              ${row.coverage ?? '—'}`,
      )
  }
}

export function showReviewCommand(
  argv: string[],
  flags: ReviewFlags,
  { log }: ReviewPresentation,
): void {
  if (!argv[2]) throw new Error(`${PLATFORM_SLUG} review show <number|uuid> [--json]`)
  const review = getReview(resolveReviewIdentifier(db(), argv[2]))
  if (flags.has('json')) log(JSON.stringify(review))
  else {
    log(
      `review ${review.number} recorded=${review.recorded_at} completed=${review.completed_at ?? '—'} projects=${review.projects.join(',') || '—'} tier/risk/size=${review.tier ?? '—'}/${review.risk ?? '—'}/${review.size ?? '—'} current=${review.current_class ?? '—'}`,
    )
    if (review.outdated_reason) log(`outdated ${review.outdated_at}: ${review.outdated_reason}`)
    for (const lens of review.lenses) {
      log(
        `lens run ${lens.run_record_id}: ${lens.lens} ${lens.agent}/${lens.model ?? '—'} tree=${lens.reviewed_tree ?? '—'} head=${lens.head_commit ?? '—'}`,
      )
      log(`  ref ${lens.review_ref}: ${lens.pin.resolves ? lens.pin.commit : 'unresolved'}`)
      log(
        `  grading ${Object.entries(lens.grading)
          .map(([key, value]) => `${key}=${value ?? '—'}`)
          .join(' ')}`,
      )
    }
    for (const finding of review.findings) printReviewFinding(finding, log)
  }
}

export async function yieldReviewCommand(
  flags: ReviewFlags,
  { log }: ReviewPresentation,
  subscriptionCost: ReviewYieldCostContext,
  space?: LocalRowSpaceFilter,
): Promise<void> {
  const since = flags.flag('since')
  if (since && !z.iso.datetime().safeParse(since).success) {
    throw new Error('--since must be an ISO datetime (for example 2026-01-01T00:00:00Z)')
  }
  const until = flags.flag('until')
  if (until && !z.iso.datetime().safeParse(until).success) {
    throw new Error('--until must be an ISO datetime (for example 2026-01-08T00:00:00Z)')
  }
  if (flags.flag('task') && flags.flag('key'))
    throw new Error('--task and --key are aliases; supply only one')
  const { reviewYield, renderReviewYieldHuman } = await import('./review-yield.ts')
  const database = new Database(DB_PATH, { readonly: true })
  try {
    const report = reviewYield(
      {
        project: flags.flag('project'),
        since,
        until,
        task: flags.flag('task') ?? flags.flag('key'),
        lens: flags.flag('lens'),
        agent: flags.flag('agent'),
      },
      database,
      subscriptionCost,
      space,
    )
    log(flags.has('json') ? JSON.stringify(report) : renderReviewYieldHuman(report))
  } finally {
    database.close()
  }
}

export async function reviewTierCommandOutput(value: string, cwd: string) {
  const target = await resolveTierTarget(value, cwd)
  return {
    cwd: target.project.path,
    branch: target.branch,
    tip: target.to,
    output: await reviewTierOutputForTarget(target),
  }
}

export function coverageAuditReviewCommand(
  flags: ReviewFlags,
  { log }: ReviewPresentation,
  space?: LocalRowSpaceFilter,
): void {
  const database = new Database(DB_PATH, { readonly: true })
  try {
    const audit = coverageAudit(database, space)
    if (flags.has('json')) log(JSON.stringify(audit))
    else
      log(
        `${audit.count} completed review${audit.count === 1 ? '' : 's'} reviewed trunk` +
          (audit.review_record_ids.length ? `: ${audit.review_record_ids.join(', ')}` : '') +
          `\npartial reviews: ${
            audit.partial_review_record_ids.length
              ? audit.partial_review_record_ids.join(', ')
              : 'none'
          }`,
      )
  } finally {
    database.close()
  }
}

export function recordReviewCommand(
  argv: string[],
  _flags: ReviewFlags,
  { log }: ReviewPresentation,
): void {
  const runIds = argv.slice(2).map((value) => resolveRunIdentifier(db(), value))
  if (!runIds.length) throw new Error(`${PLATFORM_SLUG} review record <run-id>...`)
  const entries = runIds.map((runId) => {
    const row = db().query('SELECT output_path FROM run WHERE record_id=?').get(runId) as {
      output_path: string | null
    } | null
    if (!row?.output_path || !existsSync(row.output_path)) {
      throw new Error(reviewCaptureRefusal(runId, 'missing'))
    }
    const output = parseReviewOutput(readFileSync(row.output_path, 'utf8'))
    if (!output) throw new Error(reviewCaptureRefusal(runId, 'invalid'))
    return { runId, output }
  })
  const reviewRecordId = recordReviews(entries)
  const review = getReview(reviewRecordId)
  const mirrorRuns = entries
    .filter(({ runId }) => {
      const row = db()
        .query(`SELECT mcp_connected, mcp_error FROM run WHERE record_id=?`)
        .get(runId) as {
        mcp_connected: number | null
        mcp_error: string | null
      }
      return row.mcp_connected === 0 && row.mcp_error?.startsWith('mirror:')
    })
    .map(({ runId }) => runId)
  log(
    `recorded review ${review.number}` +
      (mirrorRuns.length
        ? ` — MIRROR lens run${mirrorRuns.length === 1 ? '' : 's'} ${mirrorRuns.join(', ')}`
        : ''),
  )
}

export function triageReviewCommand(
  argv: string[],
  flags: ReviewFlags,
  { log }: ReviewPresentation,
): void {
  const reviewInput = argv[2]
  const finding = Number(argv[3])
  const disposition = argv[4] as Disposition
  if (!reviewInput || !finding || !DISPOSITIONS.includes(disposition)) {
    throw new Error(
      `${PLATFORM_SLUG} review triage <review-id> <finding> <accepted|modified|rejected|skipped> [--category X] [--severity ${REVIEW_SEVERITY.join('|')}]`,
    )
  }
  const reviewRecordId = resolveReviewIdentifier(db(), reviewInput)
  triageFinding(
    reviewRecordId,
    finding,
    disposition,
    flags.flag('category'),
    flags.flag('severity'),
  )
  const reviewNumber = getReview(reviewRecordId).number
  log(`triaged finding ${reviewNumber}/${finding}: ${disposition}`)
}

export function completeReviewCommand(
  argv: string[],
  _flags: ReviewFlags,
  { log }: ReviewPresentation,
): void {
  const reviewInput = argv[2]
  if (!reviewInput) throw new Error(`${PLATFORM_SLUG} review complete <number|uuid>`)
  const reviewRecordId = resolveReviewIdentifier(db(), reviewInput)
  completeReview(reviewRecordId)
  log(`completed review ${getReview(reviewRecordId).number}`)
}

export function pinsReviewCommand(flags: ReviewFlags, { log }: ReviewPresentation): void {
  const pins = reviewPins(flags.has('prune'))
  if (!pins.length) {
    log('no review pins')
    return
  }
  for (const pin of pins) {
    log(
      `${pin.project} review ${pin.reviewNumber} run ${pin.runId} ${pin.commit} ` +
        `completed=${pin.completed} superseded=${pin.superseded} landed=${pin.landed}` +
        (pin.deleted ? ' deleted' : ''),
    )
  }
}

export function calibrationReviewCommand(
  argv: string[],
  flags: ReviewFlags,
  { log }: ReviewPresentation,
): void {
  const [lens, agent, model] = argv.slice(2).filter((value) => value !== '--json')
  if (!lens && !agent && !model) {
    const fleet = reviewCalibrationFleet((name) => AGENTS[name]?.baseUrl)
    if (flags.has('json')) log(JSON.stringify(fleet))
    else {
      log(
        `review calibration fleet (last ${REVIEW_WINDOW} completed reviews; precision floor ${MIN_REVIEW_TRIAGED} triaged)`,
      )
      if (!fleet.length) log('no review calibration evidence')
      for (const cell of fleet)
        log(
          `${cell.lens}/${cell.agent}/${cell.model ?? '—'} n=${cell.n} ` +
            (cell.n < MIN_REVIEW_TRIAGED
              ? `below floor (${cell.n}/${MIN_REVIEW_TRIAGED} triaged)`
              : `precision=${cell.precision!.toFixed(2)}`) +
            ` basis=${cell.basis ?? '—'} last_graded_at=${cell.last_graded_at ?? '—'}`,
        )
    }
    return
  }
  if (!lens || !agent || !model)
    throw new Error(`${PLATFORM_SLUG} review calibration [<lens> <agent> <model>] [--json]`)
  const calibration = reviewCalibration(lens, agent, model, requireAgent(agent).baseUrl)
  if (flags.has('json')) {
    log(JSON.stringify(calibration))
  } else {
    log(
      calibration.precision === null
        ? `${lens}/${agent}: insufficient evidence (${calibration.triaged} triaged)`
        : `${lens}/${agent}: ${calibration.precision.toFixed(2)} (${calibration.hits}/${calibration.triaged}, ${calibration.basis})`,
    )
    log(`  MCP: MIRROR=${calibration.mirror_lenses}`)
    for (const name of ['reproduced', 'coverage', 'limits', 'overlap'] as const) {
      const distribution = calibration[name]
      const cells = Object.keys(distribution.counts).map((value) => {
        const count = distribution.counts[value as keyof typeof distribution.counts]
        const share = distribution.shares[value as keyof typeof distribution.shares]
        return `${value}=${count}${share === null ? '' : ` (${(share * 100).toFixed(0)}%)`}`
      })
      log(`  ${name}: ${cells.join(', ')}, ungraded=${distribution.ungraded}`)
    }
    const severity = calibration.severity
    log(
      `  severity: agreed=${severity.counts.agreed}, changed=${severity.counts.changed}, not-comparable=${severity.counts.not_comparable}, not-assessed=${severity.counts.not_assessed}`,
    )
    for (const [tier, counts] of Object.entries(calibration.tiers)) {
      log(
        `  tier ${tier}: reviews=${counts.reviews}, lenses=${counts.lenses}, accepted=${counts.findings_accepted}, rejected=${counts.findings_rejected}, rounds=${counts.rounds.min ?? '—'}/${counts.rounds.median ?? '—'}/${counts.rounds.max ?? '—'} min/median/max`,
      )
    }
  }
}
