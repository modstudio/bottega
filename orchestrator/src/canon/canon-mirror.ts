// concern: canon-mirror
/** Owns the scheduled store-to-repository canon publication lifecycle. */
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { nulPathListArgs, splitNulPaths } from '../../../shared/git-path-list.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { redactSecretShaped } from '../../../shared/secret-shaped.ts'
import { conformingNoteText } from '../../../shared/write-shape.ts'
import { type CloseOutResult, persistCloseOutDetail } from '../close/close-out.ts'
import {
  type CloseOutPreparation,
  prepareCloseOut,
  prepareCursorWorktreeClear,
} from '../close/close-out-preparation.ts'
import { closeTerminalChainQuestions } from '../close/close-out-questions.ts'
import { completePreparedTreeNaming } from '../close/close-out-tree-naming.ts'
import {
  type GitHubTokenEnvironment,
  githubTokenEnvironmentForRepository,
} from '../config/github-token.ts'
import { db, nowIso, sessionId, writableDb, writeTransaction } from '../database/db.ts'
import { runWithGitFetchRetry } from '../git/fetch-retry.ts'
import { targetGitEnvironment } from '../git/git-environment.ts'
import { fileNote, listHubNotes } from '../mcp/hub-notes.ts'
import { withWorktreeCreateLock } from '../project/project-lock.ts'
import { type Project, projects, registeredCheckoutRoots, stackAt } from '../project/projects.ts'
import { createPullRequestAdmittedWithPolicy } from '../pull-request/pr-admission.ts'
import { assertPullRequestTaskCursorAdmission } from '../pull-request/task-cursor-admission.ts'
import { recordCreatedWorktreeClaims } from '../resources/resource-claims.ts'
import { acquireRunLease } from '../run/run-lease.ts'
import { nextRunNumber } from '../run/run-number.ts'
import { CANON_MIRROR_JOB, canonMirrorPublicationBranch } from '../run/synthetic-lifecycle-job.ts'
import {
  adoptSystemCheckout,
  createSystemCheckout,
  removeSystemCheckout,
} from '../system-checkout/system-checkout.ts'
import { resolveProjectAutonomy } from '../workflow/autonomy-scopes.ts'
import { productionWorkflowTree } from '../workflow/workflow-tree-store.ts'
import {
  cleanRunTree,
  inspectTreeOwnership,
  readWorktreeMarker,
} from '../worktree/worktree-attribution.ts'
import { applyHydration } from './canon-apply.ts'
import { collectCanonLintInput, collectCanonTreeAtRef } from './canon-files.ts'
import { emptyStoreHydrationRefusal, hydrationDrift, planHydration } from './canon-hydrate.ts'
import { introducedCanonFindings, lintCanon } from './canon-lint.ts'
import {
  type CanonMirrorRows,
  canonMirrorAuthoritativeSnapshot,
  type VersionedReviewFunnelPolicy,
} from './canon-mirror-authoritative-snapshot.ts'
import { mirrorCheckoutDirty } from './canon-mirror-checkout.ts'
import { appendMirrorFailure, mirrorFailureText } from './canon-mirror-failure.ts'
import { decideLeftoverDisposition, leftoverDispositionMessage } from './canon-mirror-leftover.ts'
import { canonMirrorLintDecision } from './canon-mirror-lint-decision.ts'
import { canonMirrorMergeArgs, decideCanonMirrorMerge } from './canon-mirror-merge-decision.ts'
import type { CanonMirrorPort } from './canon-mirror-port.ts'
import { parseCanonMirrorPullRequest as parsePullRequest } from './canon-mirror-pull-request.ts'
import {
  assertHydrationDoesNotRevertBranchCanon,
  type CanonMirrorRevisionSnapshot,
  canonMirrorCommitBody,
  revisionRows,
} from './canon-mirror-revisions.ts'
import {
  canonHydrateEmptyProjectStoreRefusal,
  canonMirrorLandingMovedRefusal,
  canonMirrorPullRequestForeignRefusal,
  canonMirrorWorktreeNoBranchRefusal,
  canonMirrorWorktreeUnownedRefusal,
} from './canon-refusals.ts'

export type { CanonMirrorPort } from './canon-mirror-port.ts'

export function screenCanonMirrorError(
  value: unknown,
  knownCommits: readonly string[] = [],
): string {
  const text = value instanceof Error ? value.message : String(value)
  return redactSecretShaped(text, { knownCommits }).text
}
function spawn(
  cwd: string,
  args: string[],
  githubEnvironment: GitHubTokenEnvironment = {},
): ReturnType<typeof startBoundedSync> {
  return startBoundedSync(args, {
    budget: 'git-plumbing',
    cwd,
    env: { ...targetGitEnvironment(cwd), ...githubEnvironment },
  })
}
function command(
  cwd: string,
  args: string[],
  githubEnvironment: GitHubTokenEnvironment = {},
): string {
  const child = runWithGitFetchRetry(args, () => {
    const attempt = spawn(cwd, args, githubEnvironment)
    return {
      result: attempt,
      succeeded: attempt.exitCode === 0,
      stderr: attempt.stderr?.toString().trim() || `exit ${attempt.exitCode}`,
    }
  })
  if (child.exitCode !== 0) {
    const detail = child.stderr?.toString().trim() || `exit ${child.exitCode}`
    const safe = screenCanonMirrorError(detail)
    throw new Error(`${args.join(' ')} failed: ${safe}`)
  }
  return child.stdout?.toString().trim() ?? ''
}

function canonMirrorForgePort(
  githubEnvironment: GitHubTokenEnvironment,
): Pick<
  CanonMirrorPort,
  'push' | 'pullRequest' | 'openPullRequest' | 'refreshPullRequest' | 'merge'
> {
  const portCommand = (cwd: string, args: string[]) => command(cwd, args, githubEnvironment)
  const pullRequest: CanonMirrorPort['pullRequest'] = (path, branch) =>
    parsePullRequest(
      portCommand(path, [
        'gh',
        'pr',
        'list',
        '--state',
        'open',
        '--head',
        branch,
        '--json',
        'number,url,headRefOid,headRefName,baseRefName,statusCheckRollup',
      ]),
    )
  return {
    push(path, branch, expected) {
      portCommand(path, [
        'git',
        'push',
        `--force-with-lease=${branch}:${expected ?? ''}`,
        'origin',
        `HEAD:refs/heads/${branch}`,
      ])
    },
    pullRequest,
    openPullRequest(path, branch, title, bodyFile, policy) {
      createPullRequestAdmittedWithPolicy(
        ['--title', title, '--body-file', bodyFile],
        path,
        policy,
        githubEnvironment,
        branch,
      )
      const opened = pullRequest(path, branch)
      if (!opened) throw new Error('opened pull request could not be read back')
      return opened
    },
    refreshPullRequest(path, branch, number, title, bodyFile) {
      portCommand(path, [
        'gh',
        'pr',
        'edit',
        String(number),
        '--title',
        title,
        '--body-file',
        bodyFile,
      ])
      const refreshed = pullRequest(path, branch)
      if (!refreshed) throw new Error(`pull request ${number} could not be read back`)
      return refreshed
    },
    merge: (path, number, commit) => {
      // gh exposes a head-SHA precondition but no corresponding base-SHA precondition.
      portCommand(path, canonMirrorMergeArgs(number, commit))
    },
  }
}

const noChangeTree = async () => ({ matched: false as const })
const canonCloseOutOptions = { intent: 'landed' as const, releaseChangeTree: noChangeTree }

export function canonMirrorPortFor(githubEnvironment: GitHubTokenEnvironment): CanonMirrorPort {
  const portCommand = (cwd: string, args: string[]) => command(cwd, args, githubEnvironment)
  const port: CanonMirrorPort = {
    acquireLease: (runId) => acquireRunLease(runId),
    fetch: (p) => {
      portCommand(p.path, ['git', 'fetch', 'origin', p.settings.trunk!])
    },
    remoteBranchTip: (p, branch) => {
      const out = portCommand(p.path, [
        'git',
        'ls-remote',
        '--heads',
        'origin',
        `refs/heads/${branch}`,
      ])
      return out ? (out.split(/\s+/)[0] ?? null) : null
    },
    remoteTrunkTip: (p, trunk) => {
      const out = portCommand(p.path, ['git', 'ls-remote', 'origin', `refs/heads/${trunk}`])
      return out ? (out.split(/\s+/)[0] ?? null) : null
    },
    refTip: (p, ref) => portCommand(p.path, ['git', 'rev-parse', ref]),
    treeDirty: mirrorCheckoutDirty,
    unpushedCommitCount: (path, refs) =>
      Number(portCommand(path, ['git', 'rev-list', '--count', 'HEAD', '--not', ...refs])),
    resetTree: (path, base) => {
      portCommand(path, ['git', 'reset', '--hard', base])
      cleanRunTree(path)
    },
    lastPathCommit: (path, base, file) => {
      const out = portCommand(path, ['git', 'log', '-1', '--format=%H%x00%cI', base, '--', file])
      if (!out) return null
      const [sha, at] = out.split('\0')
      return sha && at ? { sha, at } : null
    },
    createTree: ({ project, path, base, runId }) => {
      createSystemCheckout(
        { path, branch: '', base, repoRoot: project.path, source: 'git', mintedBranch: null },
        runId,
        CANON_MIRROR_JOB,
      )
    },
    treeHead: (path) => portCommand(path, ['git', 'rev-parse', '--verify', 'HEAD']),
    changedPaths: (path) =>
      splitNulPaths(
        portCommand(path, ['git', ...nulPathListArgs(['diff', '--cached', '--name-only'])]),
      ),
    stage: (path) => {
      portCommand(path, ['git', 'add', '--all'])
    },
    commit: (path, subject, body) => {
      portCommand(path, ['git', 'commit', '-m', subject, '-m', body])
      return portCommand(path, ['git', 'rev-parse', 'HEAD'])
    },
    ...canonMirrorForgePort(githubEnvironment),
    admitPullRequest: async (project, branch) => {
      await assertPullRequestTaskCursorAdmission({
        command: 'pr create',
        project,
        branch,
        systemJob: CANON_MIRROR_JOB,
        checkoutRoots: registeredCheckoutRoots(),
      })
    },
    prepareRelease: prepareCloseOut,
    releaseRun: (runId, preparation) => {
      const clearCursorWorktrees = prepareCursorWorktreeClear(runId, preparation)
      const result = removeSystemCheckout(runId, canonCloseOutOptions, preparation)
      return {
        ...result,
        cursorCleanup: completePreparedTreeNaming(
          result,
          false,
          clearCursorWorktrees,
          (completed) => persistCloseOutDetail(completed, 'landed'),
        ),
      }
    },
  }
  return port
}

type MirrorResult = { project: string; text: string; failed: boolean }

function createLifecycleRun(project: Project, key: string): string {
  writableDb()
  const prompt = `canon mirror ${project.name}`
  return (
    db()
      .query(
        `INSERT INTO run
     (record_id,number,started_at,agent,job,repo,project_record_id,cwd,prompt_sha,prompt_bytes,prompt_head,status,
      session_id,launch_cwd,launch_key,launch_base,stack,evidence_excluded,pid)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,'running',?,?,?,?,?,?,?) RETURNING record_id`,
      )
      .get(
        newRecordId(),
        nextRunNumber(db()),
        nowIso(),
        '(architect)',
        CANON_MIRROR_JOB,
        project.name,
        project.recordId,
        project.path,
        createHash('sha256').update(prompt).digest('hex').slice(0, 16),
        Buffer.byteLength(prompt),
        prompt,
        sessionId(),
        project.path,
        key,
        `origin/${project.settings.trunk}`,
        stackAt(project.path),
        'canon mirror lifecycle row; not agent execution',
        process.pid,
      ) as { record_id: string }
  ).record_id
}
function recordTree(runId: string, project: Project, path: string, base: string): void {
  writeTransaction(() => {
    db()
      .query(
        `UPDATE run SET cwd=?,worktree=?,base_commit=?,worktree_source='git' WHERE record_id=?`,
      )
      .run(project.path, path, base, runId)
    recordCreatedWorktreeClaims(db(), {
      rootRunId: runId,
      runId,
      projectId: project.recordId,
      owned: true,
      path,
      head: base,
      mintedBranch: null,
      label: String(runId),
      claimedAt: nowIso(),
    })
  })
}
function setRunTerminal(runId: string, started: number, error?: string): void {
  const safe = error ? screenCanonMirrorError(error) : null
  db()
    .query(`UPDATE run SET status=?,latency_ms=?,exit_code=?,error=?,pid=NULL WHERE record_id=?`)
    .run(safe ? 'failed' : 'ok', Date.now() - started, safe ? 1 : 0, safe, runId)
}
function releaseLifecycle(
  port: CanonMirrorPort,
  runId: string,
  preparation: CloseOutPreparation,
  execution: MirrorExecution,
): string | null {
  try {
    const closed = port.releaseRun(runId, preparation)
    execution.questionRootIds.push(...(closed.questionRootIds ?? []))
    if (closed.cursorCleanup) execution.cursorCleanups.push(closed.cursorCleanup)
    return ['released', 'absent'].includes(closed.outcome)
      ? null
      : screenCanonMirrorError(`canon mirror cleanup ${closed.outcome}: ${closed.detail}`)
  } catch (cause) {
    return screenCanonMirrorError(`canon mirror cleanup failed: ${screenCanonMirrorError(cause)}`)
  }
}

type Publication = { tip: string; base: string }
function remoteOwnershipRefusal(
  branch: string,
  remoteTip: string | null,
  previous: Publication | null,
): string | null {
  if (remoteTip === null || remoteTip === previous?.tip) return null
  return previous
    ? `refusing remote branch ${branch}: expected recorded tip ${previous.tip}, found ${remoteTip ?? 'absent'}`
    : `refusing unowned remote branch ${branch} at ${remoteTip}; no prior canon-mirror publication recorded it`
}
function previousPublication(project: Project, key: string, runId: string): Publication | null {
  return db()
    .query<Publication, [string, string, string, string]>(
      `SELECT head_commit tip,base_commit base FROM run
     WHERE record_id<>? AND job=? AND launch_key=? AND head_commit IS NOT NULL
       AND project_record_id=?
     ORDER BY number DESC LIMIT 1`,
    )
    .get(runId, CANON_MIRROR_JOB, key, project.recordId) as Publication | null
}
function releaseOwnedLeftover(
  project: Project,
  path: string,
  port: CanonMirrorPort,
  preparation: CloseOutPreparation,
  execution: MirrorExecution,
  dryRun: boolean,
): string | null {
  if (!existsSync(path)) return null
  const owners = db()
    .query<
      { record_id: string; launch_key: string | null; base_commit: string | null },
      [string, string, string]
    >(
      `SELECT record_id,launch_key,base_commit FROM run WHERE job=? AND worktree=?
     AND project_record_id=? ORDER BY number`,
    )
    .all(CANON_MIRROR_JOB, path, project.recordId)
  const marker = readWorktreeMarker(path)
  const owner = marker.runRecordId
    ? owners.find((row) => row.record_id === marker.runRecordId)
    : owners.at(-1)
  if (!owner) throw canonMirrorWorktreeUnownedRefusal()
  const adoption = adoptSystemCheckout(
    owner.record_id,
    CANON_MIRROR_JOB,
    dryRun,
    CANON_MIRROR_JOB,
    project.path,
  )
  if (adoption.kind === 'held') throw new Error(adoption.reason)
  if (
    adoption.kind !== 'would-adopt' &&
    inspectTreeOwnership(path, project.path, [owner.record_id]) !== 'owned'
  )
    throw canonMirrorWorktreeUnownedRefusal()
  const branch = canonMirrorPublicationBranch(CANON_MIRROR_JOB, owner.launch_key)
  if (!branch || !owner.base_commit) throw canonMirrorWorktreeNoBranchRefusal()
  const remoteTip = port.remoteBranchTip(project, branch)
  const dirty = port.treeDirty(path)
  const unpushedCommitCount = port.unpushedCommitCount(
    path,
    remoteTip ? [owner.base_commit, remoteTip] : [owner.base_commit],
  )
  const disposition = decideLeftoverDisposition({
    dirty,
    unpushedCommitCount,
    dryRun,
  })
  const message = leftoverDispositionMessage(disposition, {
    path,
    branch,
    unpushedCommitCount,
  })
  if (disposition.action === 'report') return message
  if (disposition.action === 'refuse') throw new Error(message!)
  if (disposition.action === 'reclaim') port.resetTree(path, owner.base_commit)
  const closed = port.releaseRun(owner.record_id, preparation)
  execution.questionRootIds.push(...(closed.questionRootIds ?? []))
  if (closed.cursorCleanup) execution.cursorCleanups.push(closed.cursorCleanup)
  if (!['released', 'absent'].includes(closed.outcome) || existsSync(path)) {
    throw new Error(
      `owned canon mirror worktree ${path} could not be released: ${closed.outcome}: ${closed.detail}`,
    )
  }
  return null
}

type MirrorExecution = {
  pushed: boolean
  base: string | null
  commit: string | null
  knownCommits: string[]
  questionRootIds: string[]
  cursorCleanups: Promise<CloseOutResult>[]
}

function mirrorOwnership(
  project: Project,
  key: string,
  branch: string,
  runId: string,
  port: CanonMirrorPort,
  execution: MirrorExecution,
): { previous: Publication | null; remoteTip: string | null } {
  const previous = previousPublication(project, key, runId)
  const remoteTip = port.remoteBranchTip(project, branch)
  execution.knownCommits = [remoteTip, previous?.tip, previous?.base].filter(
    (tip): tip is string => typeof tip === 'string',
  )
  const refusal = remoteOwnershipRefusal(branch, remoteTip, previous)
  if (refusal) throw new Error(refusal)
  return { previous, remoteTip }
}

function emptyMirrorExecution(): MirrorExecution {
  return {
    pushed: false,
    base: null,
    commit: null,
    knownCommits: [],
    questionRootIds: [],
    cursorCleanups: [],
  }
}

async function finishMirrorCursorCleanups(
  outcome: MirrorResult,
  execution: MirrorExecution,
): Promise<MirrorResult> {
  for (const pending of execution.cursorCleanups) {
    const closed = await pending
    if (closed.cursorCleanupFailure) {
      outcome.failed = true
      outcome.text = mirrorFailureText(screenCanonMirrorError(closed.cursorCleanupFailure))
      continue
    }
    for (const notice of closed.clearedCursorClaims ?? []) outcome.text += `; ${notice}`
  }
  return outcome
}

function recordPushedTip(runId: string, commit: string): void {
  db().query('UPDATE run SET head_commit=? WHERE record_id=?').run(commit, runId)
}

function refuseEmptyStoreHydration(projectRowCount: number, deleteCount: number): void {
  if (emptyStoreHydrationRefusal({ projectRowCount, deleteCount }))
    throw canonHydrateEmptyProjectStoreRefusal()
}

type MirrorPublicationInput = {
  project: Project
  dryRun: boolean
  port: CanonMirrorPort
  runId: string
  key: string
  trunk: string
  branch: string
  path: string
  started: number
  shipLevel: string
  execution: MirrorExecution
  releasePreparation: CloseOutPreparation
  rows: CanonMirrorRows
  revisions: CanonMirrorRevisionSnapshot
  reviewPolicy: VersionedReviewFunnelPolicy
}

function prepareMirrorPublication(input: MirrorPublicationInput):
  | { result: MirrorResult }
  | {
      base: string
      rows: CanonMirrorRows
      plan: ReturnType<typeof planHydration>
    } {
  const { project, dryRun, port, runId, trunk, path, started, execution } = input
  port.fetch(project)
  const base = port.refTip(project, `origin/${trunk}`)
  const landed = collectCanonTreeAtRef(project.path, base)
  const { rows } = input
  const plan = planHydration({ rows, tree: landed.tree })
  const drift = hydrationDrift(plan)
  const leftoverReport = releaseOwnedLeftover(
    project,
    path,
    port,
    input.releasePreparation,
    execution,
    dryRun,
  )
  if (drift.length === 0) {
    setRunTerminal(runId, started)
    return {
      result: {
        project: project.name,
        failed: false,
        text: leftoverReport
          ? `left open, dry-run: ${leftoverReport}; nothing to do`
          : 'nothing to do',
      },
    }
  }
  if (dryRun) {
    setRunTerminal(runId, started)
    return {
      result: {
        project: project.name,
        failed: false,
        text: `left open, dry-run: ${leftoverReport ? `${leftoverReport}; ` : ''}${drift.length} paths differ`,
      },
    }
  }
  return { base, rows, plan }
}

function performMirrorPublication(input: MirrorPublicationInput): MirrorResult {
  const { project, port, runId, key, branch, path, execution } = input
  const prepared = prepareMirrorPublication(input)
  if ('result' in prepared) return prepared.result
  const { base, rows, plan } = prepared
  refuseEmptyStoreHydration(
    rows.filter((row) => row.subject === project.name).length,
    plan.deletes.length,
  )
  assertHydrationDoesNotRevertBranchCanon({
    project: project.name,
    revisions: input.revisions,
    base,
    plan,
    rows,
    lastPathCommit: (file) => port.lastPathCommit(project.path, base, file),
  })
  const { previous, remoteTip } = mirrorOwnership(project, key, branch, runId, port, execution)
  recordTree(runId, project, path, base)
  execution.base = base
  port.createTree({ project, path, base, runId })
  const baseline = lintCanon(collectCanonLintInput(path)).findings
  applyHydration(path, plan)
  port.stage(path)
  const findings = introducedCanonFindings(
    baseline,
    lintCanon(collectCanonLintInput(path)).findings,
  )
  const lintDecision = canonMirrorLintDecision(findings)
  if (lintDecision.refusal) throw new Error(lintDecision.refusal)
  const lintWarnings = lintDecision.warnings.length ? `; ${lintDecision.warnings.join('; ')}` : ''
  const changed = port.changedPaths(path)
  const commit = port.commit(
    path,
    `${key} sync canon from the store`,
    canonMirrorCommitBody(revisionRows(input.revisions, changed)),
  )
  execution.commit = commit
  port.push(path, branch, remoteTip === null ? null : previous!.tip)
  execution.pushed = true
  recordPushedTip(runId, commit)
  return finishPullRequestPublication(input, commit, base, previous, lintWarnings)
}

function finishPullRequestPublication(
  input: MirrorPublicationInput,
  commit: string,
  base: string,
  previous: Publication | null,
  lintWarnings: string,
): MirrorResult {
  const { project, port, runId, key, trunk, branch, path, started } = input
  const existing = port.pullRequest(path, branch)
  if (
    existing &&
    (existing.headRef !== branch ||
      existing.baseRef !== trunk ||
      (existing.headSha !== previous?.tip && existing.headSha !== commit))
  ) {
    throw canonMirrorPullRequestForeignRefusal(
      existing.number,
      `${branch} -> ${trunk} at ${previous?.tip ?? commit} or ${commit}`,
      `${existing.headRef} -> ${existing.baseRef} at ${existing.headSha}`,
    )
  }
  const bodyDir = mkdtempSync(join(tmpdir(), 'canon-mirror-pr-'))
  chmodSync(bodyDir, 0o700)
  const bodyFile = join(bodyDir, 'body.md')
  try {
    writeFileSync(
      bodyFile,
      `Automated canon hydration from the managed store.\n\nCommit: ${commit}\n`,
      {
        flag: 'wx',
        mode: 0o600,
      },
    )
    const title = `${key} sync canon from the store`
    const pr = existing
      ? port.refreshPullRequest(path, branch, existing.number, title, bodyFile)
      : port.openPullRequest(path, branch, title, bodyFile, input.reviewPolicy)
    const decision = decideCanonMirrorMerge({
      shipLevel: input.shipLevel,
      headMatches: pr.headSha === commit,
      baseUnchanged: port.remoteTrunkTip(project, trunk) === base,
      checks: pr.checks,
    })
    if (!decision.merge) {
      setRunTerminal(runId, started)
      return {
        project: project.name,
        failed: false,
        text: `${existing ? 'PR updated' : 'PR opened'}, ${pr.url}; left open, ${decision.reason}${lintWarnings}`,
      }
    }
    // Re-read immediately before merge. gh cannot bind the base SHA atomically.
    if (port.remoteTrunkTip(project, trunk) !== base) throw canonMirrorLandingMovedRefusal()
    port.merge(path, pr.number, commit)
    setRunTerminal(runId, started)
    return { project: project.name, failed: false, text: `merged, ${pr.url}${lintWarnings}` }
  } finally {
    rmSync(bodyDir, { recursive: true, force: true })
  }
}

function failedMirrorResult(
  project: Project,
  runId: string,
  started: number,
  cause: unknown,
  knownCommits: readonly string[],
): MirrorResult {
  const reason = screenCanonMirrorError(cause, knownCommits)
  setRunTerminal(runId, started, reason)
  return { project: project.name, failed: true, text: mirrorFailureText(reason) }
}

async function closeMirrorQuestions(rootIds: readonly string[]): Promise<string | null> {
  try {
    for (const rootId of new Set(rootIds)) await closeTerminalChainQuestions(rootId, false)
    return null
  } catch (cause) {
    return screenCanonMirrorError(
      `canon mirror question cleanup failed: ${screenCanonMirrorError(cause)}`,
    )
  }
}

async function finishMirrorQuestionCleanup(
  runId: string,
  started: number,
  outcome: MirrorResult,
  rootIds: readonly string[],
): Promise<MirrorResult> {
  const failure = await closeMirrorQuestions(rootIds)
  if (!failure) return outcome
  appendMirrorFailure({ outcome, reason: failure, runId, started, setTerminal: setRunTerminal })
  return outcome
}

function prepareMirrorRemoval(input: MirrorPublicationInput, outcome: MirrorResult): void {
  const { execution, port, runId, path } = input
  if (!execution.base || !existsSync(path)) return
  const adoption = adoptSystemCheckout(
    runId,
    CANON_MIRROR_JOB,
    false,
    CANON_MIRROR_JOB,
    input.project.path,
  )
  if (adoption.kind === 'held') throw new Error(adoption.reason)
  if (execution.pushed) return

  const head = port.treeHead(path)
  if (execution.commit) {
    if (head !== execution.commit || port.treeDirty(path) !== false)
      throw new Error(
        'detached checkout kept because its HEAD or cleanliness could not be confirmed',
      )
    outcome.text += '; commit was not pushed and the next run rebuilds it from the store'
  } else {
    if (head !== execution.base)
      throw new Error('detached checkout kept because HEAD differs from its recorded base')
    port.resetTree(path, execution.base)
  }
}

function cleanupMirrorExecution(input: MirrorPublicationInput, outcome: MirrorResult): void {
  const { execution, port, runId, releasePreparation } = input
  let failure: string | null
  try {
    prepareMirrorRemoval(input, outcome)
    failure = releaseLifecycle(port, runId, releasePreparation, execution)
  } catch (cause) {
    failure = screenCanonMirrorError(
      `canon mirror cleanup failed: ${screenCanonMirrorError(cause)}`,
    )
  }
  if (failure) {
    appendMirrorFailure({
      outcome,
      reason: failure,
      runId,
      started: input.started,
      setTerminal: setRunTerminal,
    })
  }
}

function runMirrorLocked(input: MirrorPublicationInput): MirrorResult {
  const { project, port, runId, execution } = input
  let lease: ReturnType<typeof acquireRunLease> | null = null
  let outcome: MirrorResult = {
    project: project.name,
    failed: true,
    text: mirrorFailureText('mirror did not finish'),
  }
  return withWorktreeCreateLock(project.path, () => {
    try {
      lease = port.acquireLease(runId)
      outcome = performMirrorPublication(input)
      return outcome
    } catch (cause) {
      outcome = failedMirrorResult(project, runId, input.started, cause, execution.knownCommits)
      return outcome
    } finally {
      lease?.release()
      cleanupMirrorExecution(input, outcome)
    }
  })
}

async function mirrorProject(
  project: Project,
  dryRun: boolean,
  port: CanonMirrorPort,
): Promise<MirrorResult> {
  const key = project.settings.canonMirrorKey?.trim()
  if (!key) return missingMirrorKey(project)
  const trunk = project.settings.trunk?.trim()
  if (!trunk)
    return {
      project: project.name,
      failed: true,
      text: mirrorFailureText('registered project has no landing branch in settings.trunk'),
    }
  const branch = canonMirrorPublicationBranch(CANON_MIRROR_JOB, key)
  if (!branch) return missingMirrorKey(project)
  const started = Date.now()
  const runId = createLifecycleRun(project, key)
  const path = join(project.path, '.claude', 'worktrees', 'canon-mirror')
  const execution = emptyMirrorExecution()
  let releasePreparation: CloseOutPreparation | null = null
  try {
    const preparedRelease = await port.prepareRelease()
    releasePreparation = preparedRelease
    const autonomy = dryRun
      ? null
      : await resolveProjectAutonomy(
          project.name,
          undefined,
          undefined,
          productionWorkflowTree({ project: project.name }).steps,
          {},
          undefined,
          undefined,
          undefined,
          undefined,
          ['ship'],
        )
    if (!dryRun) await port.admitPullRequest(project, branch)
    const { rows, revisions, reviewPolicy } = await canonMirrorAuthoritativeSnapshot(project.name)
    const lockedOutcome = runMirrorLocked({
      project,
      dryRun,
      port,
      runId,
      key,
      trunk,
      branch,
      path,
      started,
      shipLevel: autonomy?.stages?.ship?.value ?? 'ask',
      execution,
      releasePreparation: preparedRelease,
      rows,
      revisions,
      reviewPolicy,
    })
    return await finishMirrorQuestionCleanup(
      runId,
      started,
      await finishMirrorCursorCleanups(lockedOutcome, execution),
      execution.questionRootIds,
    )
  } catch (cause) {
    const outcome = failedMirrorResult(project, runId, started, cause, execution.knownCommits)
    const cleanupFailure = releasePreparation
      ? releaseLifecycle(port, runId, releasePreparation, execution)
      : null
    if (cleanupFailure) {
      appendMirrorFailure({
        outcome,
        reason: cleanupFailure,
        runId,
        started,
        setTerminal: setRunTerminal,
      })
    }
    return await finishMirrorQuestionCleanup(
      runId,
      started,
      await finishMirrorCursorCleanups(outcome, execution),
      execution.questionRootIds,
    )
  }
}

function missingMirrorKey(project: Project): MirrorResult {
  return {
    project: project.name,
    failed: true,
    text: mirrorFailureText(
      `missing canonMirrorKey; remedy: ${PLATFORM_SLUG} project set ${project.name} --settings '{"canonMirrorKey":"<KEY>"}'`,
    ),
  }
}

async function fileFailure(result: MirrorResult, project: Project): Promise<void> {
  const text = conformingNoteText({
    point: `canon mirror: ${project.name} failed`,
    quoted: result.text,
  })
  const notes = await listHubNotes(project.name, { cwd: project.path })
  const same = notes.find((note) => note.text === text)
  await fileNote(same ? { text, same_as: same.record_id } : { text, new: true }, {
    cwd: project.path,
  })
}
export async function mirrorRepositoryCanon(input: {
  project?: string
  dryRun: boolean
  port?: CanonMirrorPort
  noteFailure?: (result: MirrorResult, project: Project) => Promise<void>
}): Promise<MirrorResult[]> {
  const selected = projects().filter(
    (p) => p.settings.managedContext === true && (!input.project || p.name === input.project),
  )
  if (input.project && selected.length === 0)
    throw new Error(`unknown managed project ${JSON.stringify(input.project)}`)
  const results: MirrorResult[] = []
  for (const project of selected) {
    const port = input.port
      ? input.port
      : canonMirrorPortFor(await githubTokenEnvironmentForRepository(project.path, project))
    const result = await mirrorProject(project, input.dryRun, port)
    results.push(result)
    if (result.failed && !input.dryRun) {
      try {
        await (input.noteFailure ?? fileFailure)(result, project)
      } catch (cause) {
        result.text += `; note filing failed: ${screenCanonMirrorError(cause)}`
      }
    }
  }
  return results
}
