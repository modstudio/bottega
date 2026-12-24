import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startBounded, startBoundedSync } from '../../../shared/bounded-process.ts'
import { FROZEN_STATE_NAMES, PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import { bottegaEntryArgv } from '../../../shared/self-spawn.ts'
import { conformingTaskComment, quotedInline } from '../../../shared/write-shape.ts'
import { releaseRunFailoverAttempts } from '../close/close-out.ts'
import { ISSUE_WORKER_SCHEMA, type IssueWorkerReply } from '../contract/contract.ts'
import type { JsonSchema } from '../contract/contract-reply.ts'
import { valueMatchesReplySchema } from '../contract/contract-reply-validator.ts'
import { DB_PATH, db } from '../database/db.ts'
import { repoRootOf } from '../git/git-environment.ts'
import { DEFAULT_TASK_KEY_PATTERN } from '../project/project-settings.ts'
import { type Project, projectByName } from '../project/projects.ts'
import { run as dispatchRun } from '../run/run.ts'
import { abandonRun } from '../run/run-stop.ts'
import type { RunResult } from '../run/run-types.ts'
import { terminalSharedGitConfigForRecordedRun } from '../run/shared-git-config-run.ts'
import { resetSandbox, resolveSecretPaths, sandboxLaunchArgv } from '../sandbox/sandbox.ts'
import { sandboxRuntimeAvailability, srtInstalled } from '../sandbox/sandbox-runtime.ts'
import { taskReader } from '../workflow/task-read-port.ts'
import { renewTaskClaim } from '../workflow/workflow-task-claim.ts'
import { DEFAULT_KEEP_TREE_HOURS, keepTreeExemption } from '../worktree/keep-tree-hold.ts'
import { worktreeDirty } from '../worktree/worktree-attribution.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import { createIssueBeforeTree, type IssueBeforeTree } from './issue-before-tree.ts'
import { catchFixTreeDisposition } from './issue-catch.ts'
import {
  boundedIssuePack,
  type FiledIssue,
  parseFiledIssue,
  seedAnswer,
  seedFromReport,
} from './issue-file.ts'
import { runIssueGate } from './issue-gate.ts'
import { linkedFixTaskText, withFiledReport } from './issue-report-document.ts'
import {
  fixVerificationResumeLine,
  issueFailureResumeLine,
  issueResumeLine,
} from './issue-resume.ts'
import {
  issueReviewDecision,
  issueReviewEvidence,
  issueReviewStartEvidence,
} from './issue-review.ts'
import { runIssueFixReviews } from './issue-review-run.ts'
import {
  filedIssueCommandPlan,
  issueFixReady,
  issueRegisterChangeProven,
  issueRunAsked,
  runFiledIssueCommand,
} from './issue-shell.ts'

export type Diagnosis = {
  status: 'done' | 'asking' | 'refused'
  outcome: 'fixed' | 'not-a-defect' | 'not-reproducible' | 'could-not-attempt' | null
  cause_location: 'orch-code' | 'register-row' | 'project-tool' | null
  cause_matched_report: boolean | null
  established_cause: string | null
  target_project: string | null
  proposed_fix: string | null
  register_change: {
    project: string
    setting: string
    current_json: string
    proposed_json: string
  } | null
  reproduction: { command: string; base_commit: string; environment: string; seed: string | null }
  before: string | null
  after: string | null
  questions:
    | {
        question: string
        options: string[] | null
        recommendation: string | null
        why: string | null
      }[]
    | null
  not_established: string
  blockers: { what: string; why: string; impact: string }[] | null
}

export const ISSUE_DIAGNOSIS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'status',
    'outcome',
    'cause_location',
    'cause_matched_report',
    'established_cause',
    'target_project',
    'proposed_fix',
    'register_change',
    'reproduction',
    'before',
    'after',
    'questions',
    'not_established',
    'blockers',
  ],
  properties: {
    status: { type: 'string', enum: ['done', 'asking', 'refused'] },
    outcome: {
      type: ['string', 'null'],
      enum: ['fixed', 'not-a-defect', 'not-reproducible', 'could-not-attempt', null],
    },
    cause_location: {
      type: ['string', 'null'],
      enum: ['orch-code', 'register-row', 'project-tool', null],
    },
    cause_matched_report: { type: ['boolean', 'null'] },
    established_cause: { type: ['string', 'null'] },
    target_project: { type: ['string', 'null'] },
    proposed_fix: { type: ['string', 'null'] },
    register_change: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          additionalProperties: false,
          required: ['project', 'setting', 'current_json', 'proposed_json'],
          properties: {
            project: { type: 'string' },
            setting: { type: 'string' },
            current_json: { type: 'string' },
            proposed_json: { type: 'string' },
          },
        },
      ],
    },
    reproduction: ISSUE_WORKER_SCHEMA.properties.reproduction,
    before: { type: ['string', 'null'] },
    after: { type: ['string', 'null'] },
    questions: ISSUE_WORKER_SCHEMA.properties.questions,
    not_established: { type: 'string' },
    blockers: ISSUE_WORKER_SCHEMA.properties.blockers,
  },
} as const

/** A task key created on orchestrator's behalf must meet the same project rule as --key. */
export function validatedTrackerTaskKey(
  value: string,
  project: Project,
  source = `${PLATFORM_SLUG} task tracker-new`,
): string {
  const keyPattern = project.settings.worktree?.keyPattern ?? DEFAULT_TASK_KEY_PATTERN
  if (!new RegExp(keyPattern).test(value)) {
    throw new Error(`${source} did not return a valid task key; returned ${JSON.stringify(value)}`)
  }
  return value
}

function jsonObjects(text: string): unknown[] {
  const out: unknown[] = []
  let depth = 0,
    start = -1,
    quoted = false,
    escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (quoted) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') quoted = false
    } else if (ch === '"') quoted = true
    else if (ch === '{') {
      if (!depth) start = i
      depth++
    } else if (ch === '}' && --depth === 0 && start >= 0) {
      try {
        out.push(JSON.parse(text.slice(start, i + 1)))
      } catch {
        /* next */
      }
      start = -1
    }
  }
  return out.reverse()
}

export function parseIssueReply<T>(text: string, schema: JsonSchema): T {
  const candidates = jsonObjects(text)
  let lastRejected: string[] | null = null
  for (const value of candidates) {
    const validation = valueMatchesReplySchema(value, schema)
    if (validation.ok) return value as T
    lastRejected = validation.failures
  }
  const failures = lastRejected?.join('; ') ?? 'no JSON object found'
  throw new Error(`issue worker reply did not match its structured contract: ${failures}`)
}

async function hub(args: string[]): Promise<string> {
  const child = await startBounded([...bottegaEntryArgv(PLATFORM_SLUG), ...args], {
    budget: 'self-cli',
    env: { ...process.env },
  })
  const { stdout, stderr, exitCode } = child
  if (exitCode !== 0)
    throw new Error(stderr.trim() || stdout.trim() || `${PLATFORM_SLUG} exited ${exitCode}`)
  return stdout.trim()
}

/** Every coordinator comment is generated, so it is cut to the comment shape rather than refused. */
async function comment(key: string, body: string, quoted?: string) {
  const fitted = conformingTaskComment(body, quoted)
  await hub(['task', 'comment', key, fitted, '--project', PLATFORM_SLUG])
}

async function commentDiagnosis(key: string, runId: string, diagnosis: Diagnosis) {
  const lead = `Issue diagnosis run ${runId}. Evidence has been captured before release.`
  await comment(key, lead, diagnosis.established_cause ?? diagnosis.outcome ?? diagnosis.status)
}

async function handoff(key: string, title: string, body: string) {
  const dir = mkdtempSync(join(tmpdir(), 'orch-issue-handoff-'))
  const path = join(dir, 'body.md')
  try {
    writeFileSync(path, body)
    const documents = (await taskReader().documents(key, { project: PLATFORM_SLUG })) as {
      id: string
      label: string
      role: string | null
    }[]
    const existing = documents.find((document) => document.role === 'handoff')
    if (existing) {
      const current = await taskReader().document(existing.label)
      await hub([
        'task',
        'doc',
        'set',
        existing.label,
        '--title',
        title,
        '--role',
        'handoff',
        '--body-file',
        path,
        '--version',
        current.version,
      ])
    } else {
      await hub([
        'task',
        'doc',
        'new',
        key,
        '--project',
        PLATFORM_SLUG,
        '--title',
        title,
        '--role',
        'handoff',
        '--body-file',
        path,
      ])
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function requestText(
  issue: FiledIssue,
  question: string,
  options: string[],
  recommendation: string,
  why: string,
  rejectedSeed: string | null = null,
) {
  return [
    'ISSUE REQUEST',
    `Issue: ${issue.key}`,
    `Decision: ${quotedInline(question, 150)}`,
    `Options: ${options.join(' | ')}`,
    `Recommendation: ${quotedInline(recommendation, 80)}`,
    `What it blocks: ${quotedInline(why, 120)}`,
    'What was established: the filed report was read; reproduction has not started.',
    ...(rejectedSeed
      ? [`Rejected seed: ${rejectedSeed}; registered options: ${options.join(' | ')}`]
      : []),
    `Answer with: ${PLATFORM_SLUG} task comment ${issue.key} "Seed: <one of the options>"`,
    issueResumeLine(issue.key),
    `What is not established: ${quotedInline(issue.notEstablished, 150)}`,
  ].join('\n')
}

function taskCommentBodies(shown: { comments?: { body?: unknown }[] }): string[] {
  return (shown.comments ?? []).flatMap((item) =>
    typeof item.body === 'string' ? [item.body] : [],
  )
}

function rejectedSeedAnswer(seeds: string[], comments: string[]): string | null {
  for (let index = comments.length - 1; index >= 0; index--) {
    const value = comments[index]!.match(/^Seed: (.+)$/)?.[1]
    if (value && !seeds.includes(value)) return value
  }
  return null
}

export function resolvedSeed(
  project: Project,
  environment: string | null,
  comments: string[],
): string | null {
  const seeds = project.settings.worktree?.seeds ?? []
  return seedAnswer(seeds, comments) ?? seedFromReport(project, environment)
}

function fixSeedRejection(target: Project, comments: string[]): string | null {
  return rejectedSeedAnswer(target.settings.worktree?.seeds ?? [], comments)
}

export function fixSeedRequired(seeds: readonly string[], seed: string | null): boolean {
  return seeds.length > 0 && seed === null
}

export function diagnosisPrompt(issue: FiledIssue, priorRecord: string): string {
  return `Independently reproduce and diagnose this filed issue in the reporting project's checkout.
Call project_brief for ${issue.reportingProject} LIVE before concluding where the cause is.
Do not edit files. Establish whether the cause is ${PLATFORM_NAME}'s own code, the live register row, or this project's own tool.
NOT REPRODUCIBLE is permitted only after attempting the supplied command in this worktree and environment.
The reproduction.command in your reply must be one shell command, run from the repository root of the project it names, that exits nonzero while the defect is present and zero once it is fixed. Prefer a focused test.
Return only the bound structured result. The bounded issue pack contains exactly the filing fields, and nothing else:
${boundedIssuePack(issue)}${priorRecord ? `\n\nPrior record on this issue, including any ruling - a ruling here is binding:\n${priorRecord}` : ''}`
}

export async function priorIssueRecord(
  shown: {
    comments?: { body?: unknown }[]
    documents?: { id?: unknown; role?: unknown }[]
  },
  showDocument: (id: string) => Promise<string> = async (id) =>
    JSON.stringify(await taskReader().document(id)),
): Promise<string> {
  const comments = taskCommentBodies(shown)
  const documents: string[] = []
  for (const document of shown.documents ?? []) {
    if (document.role !== 'handoff' || typeof document.id !== 'string') continue
    const full = JSON.parse(await showDocument(document.id)) as {
      body?: unknown
    }
    if (typeof full.body === 'string') documents.push(full.body)
  }
  return [...comments, ...documents].join('\n\n---\n\n')
}

export function fixPrompt(issue: FiledIssue, diagnosis: Diagnosis): string {
  return `Fix the independently diagnosed issue below. Re-establish the facts; the diagnosis is evidence, not a ruling.
Commit every completed or partial change to this issue branch before returning. Do not land or push.
Measure before and after in the failing condition. State the blast radius and what you could not establish.
The reproduction.command in your reply must be one shell command, run from the repository root of the project it names, that exits nonzero while the defect is present and zero once it is fixed. Prefer a focused test.
FILED TASK (bounded filing fields only):
${boundedIssuePack(issue)}

DIAGNOSIS EVIDENCE:
${JSON.stringify(diagnosis, null, 2)}`
}

function diagnosedTarget(diagnosis: Diagnosis, reporting: Project): Project | null {
  if (diagnosis.cause_location === 'orch-code') return projectByName(PLATFORM_SLUG)
  if (diagnosis.target_project) return projectByName(diagnosis.target_project)
  return reporting
}

async function shell(
  command: string,
  cwd: string,
  input: {
    project: Project
    sandboxHome: string
    workerEnvironment?: Record<string, string>
    orchStore?: string
  },
): Promise<{ ok: boolean; text: string; exitCode: number }> {
  const plan = filedIssueCommandPlan({
    command,
    worktree: cwd,
    sandboxHome: input.sandboxHome,
    path: process.env.PATH ?? '/usr/bin:/bin',
    lang: process.env.LANG ?? 'C.UTF-8',
    secretPaths: resolveSecretPaths(input.project),
    workerEnvironment: input.workerEnvironment,
  })
  if (input.orchStore) plan.env.BOTTEGA_ORCHESTRATOR_DB = input.orchStore
  try {
    const launch = await sandboxLaunchArgv(
      plan.profile,
      plan.argv[0],
      plan.argv.slice(1),
      input.sandboxHome,
    )
    return await runFiledIssueCommand(launch, cwd, plan.env)
  } finally {
    await resetSandbox()
  }
}

function argv(
  command: string[],
  cwd: string,
  env = process.env,
): { ok: boolean; text: string; exitCode: number } {
  const p = startBoundedSync(command, { budget: 'agent-cli', cwd, env })
  const text = `${p.stdout.toString()}${p.stderr.toString()}`.trim()
  return { ok: p.exitCode === 0, text: text || `exit ${p.exitCode}`, exitCode: p.exitCode }
}

async function handbackAskingIssue(
  issue: FiledIssue,
  result: Diagnosis | IssueWorkerReply,
  run: RunResult,
  stage: 'diagnosis' | 'fix',
): Promise<void> {
  const body = outcomeDocument(issue, result, undefined, [
    `Open questions: ${JSON.stringify(result.questions ?? [])}`,
    `Work: ${stage} run ${run.record_id}`,
  ])
  await handoff(issue.key, `Issue handback from ${stage} ${run.record_id}`, body)
  if (run.status !== 'asking') return
  await abandonRun(
    run.record_id,
    {
      force: false,
      note: 'issue coordinator: worker asked; questions recorded on the task',
      auditReason: null,
      presentation: {
        log: console.error,
        error: console.error,
        setExitCode: () => {},
        keptBranchLine: (branch, unique, after, id) =>
          `kept branch ${branch}: ${unique} unique, ${after ?? 'n/a'} after cut (run ${id})`,
      },
    },
    {
      lifecycleCheckpoint: () => {},
      checkSharedGitConfig: terminalSharedGitConfigForRecordedRun,
    },
  )
}

type IssueMeasurement = { ok: boolean; text: string; exitCode: number }

function notMeasured(text: string): IssueMeasurement {
  return { ok: false, text, exitCode: -1 }
}

type MeasureIssueBeforeDependencies = {
  createTree?: (target: Project, base: string) => IssueBeforeTree
  measure?: typeof shell
  releaseTree?: (runId: string) => Promise<string | null>
}

export async function measureIssueBefore(
  input: {
    command: string
    diagnosisRun: RunResult
    fixRun: RunResult
    reporting: Project
    target: Project
    sandboxHome: string
  },
  dependencies: MeasureIssueBeforeDependencies = {},
): Promise<IssueMeasurement> {
  const measure = dependencies.measure ?? shell
  if (input.target.name === input.reporting.name) {
    return input.diagnosisRun.worktree
      ? measure(input.command, input.diagnosisRun.worktree.path, {
          project: input.reporting,
          sandboxHome: input.sandboxHome,
        })
      : notMeasured('diagnosis worktree is unavailable')
  }
  if (!input.fixRun.worktree) {
    return notMeasured('fix worktree is unavailable')
  }

  const beforeTree = (dependencies.createTree ?? createIssueBeforeTree)(
    input.target,
    input.fixRun.worktree.base,
  )
  let measurement: IssueMeasurement | null = null
  let measurementError: unknown = null
  try {
    measurement = await measure(input.command, beforeTree.worktree.path, {
      project: input.target,
      sandboxHome: input.sandboxHome,
    })
  } catch (error) {
    measurementError = error
  }
  const releaseFailure = await (
    dependencies.releaseTree ?? (async (runId) => release({ record_id: runId }))
  )(beforeTree.runId)
  if (releaseFailure)
    throw new Error(
      `could not release before-measurement checkout for run ${beforeTree.runId}; the checkout is retained: ${releaseFailure}`,
    )
  if (measurementError) throw measurementError
  if (!measurement) throw new Error('before measurement returned no result')
  return measurement
}

async function reportCauseCorrection(issue: FiledIssue, fix: IssueWorkerReply): Promise<void> {
  if (fix.cause_matched_report !== false) return
  await comment(
    issue.key,
    'Reporter correction: the established cause differed from the report. See the outcome document for the measured cause.',
    fix.established_cause ?? undefined,
  )
}

export function issueReproductionCommand(
  fix: { reproduction: { command: string } } | null,
  diagnosis: { reproduction: { command: string } },
): string {
  return fix?.reproduction.command.trim() || diagnosis.reproduction.command.trim()
}

async function verifyOrHandbackFix(
  issue: FiledIssue,
  diagnosis: Diagnosis,
  diagnosisRun: RunResult,
  fixRun: RunResult,
  fix: IssueWorkerReply,
  reporting: Project,
  target: Project,
  sandboxHome: string,
  branchKey: string,
  scratchDir: string,
): Promise<void> {
  if (issueRunAsked(fixRun, fix)) {
    await handbackAskingIssue(issue, fix, fixRun, 'fix')
    return
  }
  await comment(
    issue.key,
    `Fix run ${fixRun.record_id} completed on branch ${fixRun.worktree?.branch ?? fix.branch ?? 'unknown'}; committed work is durable and coordinator verification is starting.`,
  )
  const reproductionCommand = issueReproductionCommand(fix, diagnosis)
  const before = reproductionCommand
    ? await measureIssueBefore({
        command: reproductionCommand,
        diagnosisRun,
        fixRun,
        reporting,
        target,
        sandboxHome,
      })
    : notMeasured('no reproduction command')
  const after =
    fixRun.worktree && reproductionCommand
      ? await shell(reproductionCommand, fixRun.worktree.path, {
          project: target,
          sandboxHome,
        })
      : notMeasured('no reproduction command')
  const gate = await runIssueGate(fixRun, scratchDir)
  if (!gate.fixTreeSafeToRelease) {
    throw Object.assign(new Error(gate.text), {
      runId: fixRun.record_id,
      retainFixTreeReason: `gate process for run ${fixRun.record_id} was not confirmed dead`,
    })
  }
  await comment(
    issue.key,
    `Independent measurements and gate execution ${gate.number} completed for run ${fixRun.record_id}; tier review is starting.`,
  )
  const reviewPass = await runIssueFixReviews({ issue, fixRun, target, branchKey })
  // Findings runs record their reviews as part of terminalisation. Gathering
  // here decides coordinator readiness; the owning session still judges them.
  const reviewDecision = issueReviewDecision(reviewPass.results, reviewPass.reviewNotStarted)
  const ready = issueFixReady(
    fix,
    diagnosis,
    before.exitCode,
    after.exitCode,
    gate.ok,
    reviewDecision.ready,
  )
  const extra = [
    `Coordinator before: ${before.text}`,
    `Coordinator after: ${after.text}`,
    `Coordinator gate execution ${gate.number}: ${gate.text}`,
    `Review tier: ${reviewPass.tier ?? 'not selected'}; selected lenses: ${JSON.stringify(reviewPass.selectedLenses)}`,
    ...(reviewPass.reviewNotStarted ? [issueReviewStartEvidence(reviewPass.reviewNotStarted)] : []),
    ...reviewPass.results.map(issueReviewEvidence),
    `Ready to land: ${ready ? 'yes' : 'no — handed back'}`,
    `Fix run: ${fixRun.record_id}`,
  ]
  await handoff(
    issue.key,
    ready ? 'Issue outcome: fixed, ready to land' : 'Issue handback after verification',
    outcomeDocument(
      issue,
      fix,
      fix,
      extra,
      fixVerificationResumeLine({ ready, issueKey: issue.key, fixRun, fix, target, branchKey }),
    ),
  )
  await comment(
    issue.key,
    `${ready ? 'FIXED and ready to land' : 'Handed back'} on branch ${fixRun.worktree?.branch ?? fix.branch ?? 'unknown'}; coordinator evidence is in the task document.`,
  )
  await reportCauseCorrection(issue, fix)
}

function outcomeDocument(
  issue: FiledIssue,
  result: Diagnosis | IssueWorkerReply,
  fix?: IssueWorkerReply,
  extra: string[] = [],
  resumeLine = issueResumeLine(issue.key),
) {
  return [
    `Outcome: ${result.outcome ?? 'handback'}`,
    `Cause location: ${result.cause_location ?? 'not established'}`,
    `Cause matched report: ${result.cause_matched_report == null ? 'not established' : result.cause_matched_report ? 'yes' : 'no'}`,
    `Established cause: ${result.established_cause ?? 'not established'}`,
    `Reproduction recipe: ${JSON.stringify(result.reproduction)}`,
    `Before: ${result.before ?? 'not measured'}`,
    ...('questions' in result && result.questions?.length
      ? [`Open questions: ${JSON.stringify(result.questions)}`]
      : []),
    ...(fix
      ? [
          `After: ${fix.after ?? 'not measured'}`,
          `Plain gate: ${fix.plain_gate ?? 'not run'}`,
          `Worker gate: ${fix.worker_gate ?? 'not run'}`,
          `Blast radius: ${fix.blast_radius}`,
          `Branch: ${fix.branch ?? 'none'}`,
        ]
      : []),
    ...extra,
    `What could not be established: ${result.not_established}`,
    resumeLine,
  ].join('\n\n')
}

async function release(result: Pick<RunResult, 'record_id'> | null): Promise<string | null> {
  if (!result) return null
  const failures = (await releaseRunFailoverAttempts(result.record_id)).filter(
    (closed) => !['released', 'absent', 'forgotten'].includes(closed.outcome),
  )
  return failures.length
    ? failures.map((closed) => `run ${closed.runId}: ${closed.detail}`).join('\n')
    : null
}

function runIdFromCause(cause: unknown): string | null {
  const runId = cause && typeof cause === 'object' && 'runId' in cause ? cause.runId : null
  return typeof runId === 'string' ? runId : null
}

async function releaseFailedDiagnosis(
  runId: string | null,
  job: string | undefined,
  fallback: string,
) {
  if (runId === null || job !== 'diagnose') return fallback
  const failure = await release({ record_id: runId })
  return failure ? `Diagnosis worktree was not released: ${failure}.` : fallback
}

async function recordIssueFailure(
  issue: FiledIssue,
  cause: unknown,
  fixRun: RunResult | null,
  fixContext: { target: Project; branchKey: string } | null,
): Promise<boolean> {
  const runId = runIdFromCause(cause)
  const row = runId
    ? (db()
        .query(
          'SELECT number, job, repo, cwd, worktree, branch, base_commit, worktree_source, minted_branch FROM run WHERE record_id=?',
        )
        .get(runId) as {
        number: number
        job: string
        repo: string | null
        cwd: string | null
        worktree: string | null
        branch: string | null
        base_commit: string | null
        worktree_source: Worktree['source'] | null
        minted_branch: string | null
      } | null)
    : null
  const failedFix =
    !fixRun?.worktree &&
    runId !== null &&
    row?.job === 'issue-worker' &&
    row.worktree &&
    existsSync(row.worktree)
      ? {
          record_id: runId,
          worktree: {
            path: row.worktree,
            branch: row.branch ?? 'unknown',
            base: row.base_commit ?? '',
            repoRoot:
              (row.repo ? projectByName(row.repo)?.path : null) ??
              repoRootOf(row.worktree) ??
              row.cwd ??
              process.cwd(),
            source: row.worktree_source ?? undefined,
            mintedBranch: row.minted_branch,
          },
        }
      : null
  const catchFix = fixRun?.worktree ? fixRun : failedFix
  const retainFixTreeReason =
    cause && typeof cause === 'object' && 'retainFixTreeReason' in cause
      ? String(cause.retainFixTreeReason)
      : undefined
  const disposition = catchFix?.worktree
    ? catchFixTreeDisposition(
        catchFix.worktree,
        worktreeDirty(catchFix.worktree.path).dirty,
        retainFixTreeReason,
      )
    : catchFixTreeDisposition(null, false)
  let treeRecord = await releaseFailedDiagnosis(runId, row?.job, disposition.handoff)
  if (disposition.action === 'release' && catchFix) {
    const failure = await release(catchFix)
    if (failure)
      treeRecord = `Worktree was not released: ${failure}. Branch: ${catchFix.worktree?.branch ?? 'unknown'}.`
  }
  const resumeLine = issueFailureResumeLine({
    issueKey: issue.key,
    fixRunNumber: fixRun?.number ?? null,
    failedRunNumber: row?.number ?? null,
    target: fixContext?.target.name ?? null,
    branchKey: fixContext?.branchKey ?? null,
    branch: catchFix?.worktree?.branch ?? null,
  })
  const body = [
    `Coordinator stopped: ${String((cause as Error)?.message ?? cause)}`,
    `Run: ${runId || 'none'}`,
    treeRecord,
    resumeLine,
    'What remains unresolved: the coordinator pass did not reach a recorded outcome.',
  ].join('\n\n')
  await handoff(
    issue.key,
    `Issue handback after coordinator failure${runId ? ` ${runId}` : ''}`,
    body,
  )
  await comment(
    issue.key,
    `Issue coordinator stopped; handback recorded${runId ? ` for run ${runId}` : ''}.`,
  )
  return disposition.action !== 'none'
}

const run = (input: Parameters<typeof dispatchRun>[0]) => dispatchRun(input, { renewTaskClaim })

/** Files the fix task in the target project's tracker; the argv stays literal here so the task write is counted. */
function fileLinkedFixTask(
  issue: { key: string; title: string },
  project: string,
  cause: string | null | undefined,
): Promise<string> {
  const { title, body } = linkedFixTaskText(issue, cause)
  return hub(['task', 'tracker-new', '--project', project, '--title', title, '--body', body])
}

/** Work exactly one named issue; every durable fact is written before its tree is released. */
export async function workIssue(key: string): Promise<void> {
  const started = Date.now()
  const shown = await withFiledReport(
    await taskReader().show(key, { project: PLATFORM_SLUG }),
    PLATFORM_SLUG,
  )
  const issue = parseFiledIssue(shown)
  const priorRecord = await priorIssueRecord(shown)
  if (issue.kind !== 'defect') {
    const body = [
      `This first vertical slice requires a reproducible defect; ${issue.key} is a suggestion.`,
      'No reproduction or change was attempted.',
      `What remains unresolved: ${issue.notEstablished}`,
      `${issueResumeLine(issue.key)} after a suggestion workflow is specified.`,
    ].join('\n\n')
    await handoff(issue.key, 'Issue handback: suggestion is outside the reproduction slice', body)
    await comment(
      issue.key,
      'No outcome recorded: this first slice works reproducible defects, not suggestions.',
    )
    return
  }
  const reporting = projectByName(issue.reportingProject)
  if (!reporting) throw new Error(`unknown reporting project "${issue.reportingProject}"`)
  const sandboxRuntime = await sandboxRuntimeAvailability()
  if (!srtInstalled(sandboxRuntime)) {
    const body = [
      'Coordinator could not attempt this issue because the sandbox runtime is unavailable.',
      `${sandboxRuntime.remedy[0]!.toUpperCase()}${sandboxRuntime.remedy.slice(1)}.`,
      'No reproduction or gate command was run on the host.',
      issueResumeLine(issue.key),
    ].join('\n\n')
    await handoff(issue.key, 'Issue handback: sandbox runtime is unavailable', body)
    await comment(
      issue.key,
      'Could not attempt: sandbox runtime is unavailable; no host fallback was used.',
    )
    return
  }
  const comments = taskCommentBodies(shown)
  const scratch = mkdtempSync(join(tmpdir(), 'orch-issue-'))
  const sandboxHome = join(scratch, 'home')
  mkdirSync(sandboxHome)
  let diagnosisRun: RunResult | null = null
  let fixRun: RunResult | null = null
  let fixContext: { target: Project; branchKey: string } | null = null
  let completed = false
  let fixTreeSettled = false
  try {
    const diagnosisSchema = join(scratch, 'diagnosis.schema.json')
    writeFileSync(diagnosisSchema, JSON.stringify(ISSUE_DIAGNOSIS_SCHEMA, null, 2))
    await comment(
      issue.key,
      `Coordinator started isolated diagnosis; run label: issue ${issue.key} diagnosis.`,
    )
    diagnosisRun = await run({
      job: 'diagnose',
      prompt: diagnosisPrompt(issue, priorRecord),
      cwd: reporting.path,
      schemaPath: diagnosisSchema,
      mcp: true,
      key: issue.key,
      label: `issue ${issue.key} diagnosis`,
      keepTree: keepTreeExemption(
        DEFAULT_KEEP_TREE_HOURS,
        'filed-issue coordinator verifies this tree',
      ),
    })
    const diagnosis = parseIssueReply<Diagnosis>(diagnosisRun.output, ISSUE_DIAGNOSIS_SCHEMA)
    await commentDiagnosis(issue.key, diagnosisRun.record_id, diagnosis)

    if (issueRunAsked(diagnosisRun, diagnosis)) {
      await handbackAskingIssue(issue, diagnosis, diagnosisRun, 'diagnosis')
      completed = true
      return
    }
    if (diagnosis.outcome && diagnosis.outcome !== 'fixed') {
      const body = outcomeDocument(issue, diagnosis, undefined, [
        `Work: diagnosis run ${diagnosisRun.record_id}`,
      ])
      await handoff(issue.key, `Issue outcome: ${diagnosis.outcome}`, body)
      await comment(
        issue.key,
        `Recorded ${diagnosis.outcome}; this issue remains for human closure.`,
      )
      completed = true
      return
    }
    if (diagnosis.cause_location === 'register-row') {
      if (!diagnosis.register_change)
        throw new Error('register-row diagnosis did not state an exact change')
      const change = diagnosis.register_change
      const live = projectByName(change.project)
      const actualCurrent = change.setting
        .split('.')
        .reduce<unknown>(
          (value, part) =>
            value && typeof value === 'object'
              ? (value as Record<string, unknown>)[part]
              : undefined,
          live?.settings,
        )
      let statedCurrent: unknown, proposed: unknown
      try {
        statedCurrent = JSON.parse(change.current_json)
        proposed = JSON.parse(change.proposed_json)
      } catch {
        throw new Error(
          'register change current_json and proposed_json must each contain valid JSON',
        )
      }
      const currentMatches = JSON.stringify(actualCurrent) === JSON.stringify(statedCurrent)
      const copy = join(scratch, FROZEN_STATE_NAMES.orchestratorDatabase)
      copyFileSync(DB_PATH, copy)
      const nested = change.setting
        .split('.')
        .reverse()
        .reduce<unknown>((value, part) => ({ [part]: value }), proposed)
      const reproductionCommand = issueReproductionCommand(null, diagnosis)
      const before =
        diagnosisRun.worktree && reproductionCommand
          ? await shell(reproductionCommand, diagnosisRun.worktree.path, {
              project: reporting,
              sandboxHome,
            })
          : notMeasured('no reproduction command')
      const applied = argv(
        [
          ...bottegaEntryArgv(PLATFORM_SLUG),
          'project',
          'set',
          change.project,
          '--settings',
          JSON.stringify(nested),
        ],
        reporting.path,
        { ...process.env, BOTTEGA_ORCHESTRATOR_DB: copy },
      )
      const after =
        applied.ok && diagnosisRun.worktree && reproductionCommand
          ? await shell(reproductionCommand, diagnosisRun.worktree.path, {
              project: reporting,
              sandboxHome,
              orchStore: copy,
            })
          : notMeasured(`proposal could not be applied to copied register: ${applied.text}`)
      const proven = issueRegisterChangeProven(currentMatches, before.exitCode, after.exitCode)
      const body = outcomeDocument(
        issue,
        { ...diagnosis, outcome: proven ? 'fixed' : null },
        undefined,
        [
          `Ready-to-apply register change: ${JSON.stringify(diagnosis.register_change)}`,
          `Live current value matched diagnosis: ${currentMatches ? 'yes' : `no; observed ${JSON.stringify(actualCurrent)}`}`,
          `Coordinator before against live read-only register: ${before.text}`,
          `Coordinator after against copied register: ${after.text}`,
          'Application: not performed; the live orchestrator.db remains unchanged.',
          `Ready to apply: ${proven ? 'yes' : 'no — handed back because independent measurements did not match'}`,
        ],
      )
      await handoff(
        issue.key,
        proven
          ? 'Issue outcome: fixed register change ready to apply'
          : 'Issue handback: register proposal not proven',
        body,
      )
      await comment(
        issue.key,
        proven
          ? 'FIXED in ready-to-apply form; the live register was not changed.'
          : 'Register proposal handed back; independent proof did not pass.',
      )
      completed = true
      return
    }
    const target = diagnosedTarget(diagnosis, reporting)
    if (!target) throw new Error('diagnosis did not resolve a registered target project')
    let branchKey = issue.key
    if (target.name !== PLATFORM_SLUG) {
      branchKey = validatedTrackerTaskKey(
        await fileLinkedFixTask(issue, target.name, diagnosis.established_cause),
        target,
      )
      await comment(
        issue.key,
        `Linked fix task ${branchKey} in ${target.name}; that task records origin ${issue.key}.`,
      )
    }
    const targetSeeds = target.settings.worktree?.seeds ?? []
    const fixSeed = resolvedSeed(target, issue.environment, comments)
    if (fixSeedRequired(targetSeeds, fixSeed)) {
      const body = requestText(
        issue,
        `Which ${target.name} database seed should the fix worktree use?`,
        targetSeeds,
        targetSeeds.includes('none')
          ? 'none, if the established measurement remains observable'
          : targetSeeds[0]!,
        `The writing worktree for ${target.name} cannot be created.`,
        fixSeedRejection(target, comments),
      )
      await comment(issue.key, body)
      completed = true
      return
    }
    fixContext = { target, branchKey }
    fixRun = await run({
      job: 'issue-worker',
      prompt: fixPrompt(issue, diagnosis),
      cwd: target.path,
      seed: fixSeed ?? undefined,
      key: branchKey,
      label: `issue ${issue.key} fix`,
      keepTree: keepTreeExemption(
        DEFAULT_KEEP_TREE_HOURS,
        'filed-issue coordinator verifies this tree',
      ),
    })
    const fix = parseIssueReply<IssueWorkerReply>(fixRun.output, ISSUE_WORKER_SCHEMA)
    await verifyOrHandbackFix(
      issue,
      diagnosis,
      diagnosisRun,
      fixRun,
      fix,
      reporting,
      target,
      sandboxHome,
      branchKey,
      scratch,
    )
    completed = true
  } catch (cause) {
    fixTreeSettled = await recordIssueFailure(issue, cause, fixRun, fixContext)
    completed = true
    throw cause
  } finally {
    const failures = completed
      ? [fixTreeSettled ? null : await release(fixRun), await release(diagnosisRun)].filter(Boolean)
      : []
    rmSync(scratch, { recursive: true, force: true })
    if (failures.length)
      await comment(issue.key, 'Could not release issue resources:', failures.join('\n'))
    console.error(`issue ${key} completed coordinator pass in ${Date.now() - started}ms`)
  }
}
