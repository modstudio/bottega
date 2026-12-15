// concern: review-read
/** Records an architect's read of one exact branch change group. */
import type { Database } from 'bun:sqlite'
import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record/schema.ts'
import { refusal } from '../../../shared/refusal.ts'
import { containsSecretShaped } from '../../../shared/secret-shaped.ts'
import { callerIdentityRefusal } from '../caller-classification.ts'
import { callerIdentity, nowIso, sessionId, writableDb, writeTransaction } from '../database/db.ts'
import { resolveCommitArgument } from '../git/commit-resolution.ts'
import { targetGitEnvironment } from '../git/git-environment.ts'
import type { LineageGitRunner } from '../lineage/lineage-git.ts'
import { isAncestor } from '../lineage/lineage-git.ts'
import { projectAt } from '../project/projects.ts'
import { RefusalError } from '../refusal-error.ts'
import { assertEvidenceCheckoutIdentity } from '../worktree/evidence-checkout.ts'
import { resolveReviewCommandCwd } from './review-command-cwd.ts'
import { branchRunOwnerSession, measureChangeGroup, serializePathSet } from './review-group.ts'
import { reviewLineage } from './review-lineage-store.ts'
import { enqueueReviewRead } from './review-outbox.ts'
import { reviewReadRemedy } from './review-read-remedy.ts'
import { sameStoredChangeOrWitness } from './same-change.ts'
import { type ExactChangeReplayContext, replayWitnessesForCurrent } from './same-change-git.ts'

type Flags = { flag(name: string): string | undefined }
type Presentation = { log(...values: unknown[]): void }
type Git = (cwd: string, args: string[]) => string
type ResolveCommit = (checkout: string, argument: string) => string
type ReviewReadDeps = {
  runGit: Git
  runLineageGit: LineageGitRunner
  resolveCommit: ResolveCommit
  assertCheckout: typeof assertEvidenceCheckoutIdentity
}

const git: Git = (cwd, args) => {
  const result = startBoundedSync(['git', ...args], {
    budget: 'git-plumbing',
    cwd,
    env: targetGitEnvironment(cwd),
  })
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString().trim()}`)
  }
  return result.stdout.toString().trim()
}

const lineageGit: LineageGitRunner = (cwd, args) => {
  const result = startBoundedSync(['git', ...args], {
    budget: 'git-plumbing',
    cwd,
    env: targetGitEnvironment(cwd),
  })
  const stdout = result.stdout.toString().trim()
  const stderr = result.stderr.toString().trim()
  return {
    exitCode: result.exitCode ?? -1,
    output: result.exitCode === 0 ? stdout : [stdout, stderr].filter(Boolean).join('\n'),
  }
}

const defaultDeps: ReviewReadDeps = {
  runGit: git,
  runLineageGit: lineageGit,
  resolveCommit: resolveCommitArgument,
  assertCheckout: assertEvidenceCheckoutIdentity,
}

export function latestArchitectRead(database: Database, project: string, branch: string) {
  const lineage = reviewLineage(database, project, branch)
  const row = database
    .query<{ tip: string; note: string; recorded_at: string }, string[]>(
      `SELECT tip,note,recorded_at FROM review_read
       WHERE project_record_id=(SELECT record_id FROM project WHERE name=?)
         AND branch IN (${lineage.map(() => '?').join(',')})
       ORDER BY recorded_at DESC,record_id DESC LIMIT 1`,
    )
    .get(project, ...lineage)
  return row ? { tip: row.tip, note: row.note, recordedAt: row.recorded_at } : null
}

/** Whether the branch lineage contains an architect read of this exact measured change. */
export function hasExactArchitectRead(
  database: Database,
  project: string,
  branch: string,
  patchId: string,
  zeroContextPatchId: string,
  pathSet: string,
  replay?: ExactChangeReplayContext,
): boolean {
  const lineage = reviewLineage(database, project, branch)
  const reads = database
    .query<
      { tip: string; patchId: string; zeroContextPatchId: string | null; pathSet: string },
      string[]
    >(
      `SELECT tip,patch_id AS patchId,zero_context_patch_id AS zeroContextPatchId,
              path_set AS pathSet FROM review_read
          WHERE project_record_id=(SELECT record_id FROM project WHERE name=?)
            AND branch IN (${lineage.map(() => '?').join(',')})
          ORDER BY recorded_at DESC,record_id DESC`,
    )
    .all(project, ...lineage)
  const witnessed = replay
    ? replayWitnessesForCurrent({
        context: replay,
        rows: reads,
        current: { patchId, zeroContextPatchId, pathSet },
      })
    : reads
  return witnessed.some((read) =>
    sameStoredChangeOrWitness(read, { patchId, zeroContextPatchId, pathSet }),
  )
}

export function requireBranchRunOwner(
  database: Database,
  project: string,
  branch: string,
  caller: string | null,
): string {
  if (!caller)
    throw new Error(
      `${PLATFORM_SLUG} review read is reserved for the branch run owner; ${callerIdentityRefusal(callerIdentity(), 'record an architect read')}`,
    )
  const owner = branchRunOwnerSession(database, project, branch)
  if (!owner) return caller
  if (caller !== owner)
    throw new Error(
      `${PLATFORM_SLUG} review read is reserved for the branch run owner; calling session does not own branch ${branch} from --cwd or the current directory; ${reviewReadRemedy({})}`,
    )
  return caller
}

export function recordArchitectRead(
  input: { cwd: string; sha?: string; note: string },
  suppliedDatabase?: Database,
  recordedAt = nowIso(),
  suppliedDeps: Partial<ReviewReadDeps> = {},
): string {
  const deps = { ...defaultDeps, ...suppliedDeps }
  if (process.env.BOTTEGA_DEPTH !== undefined) {
    throw new Error(
      `${PLATFORM_SLUG} review read is reserved for architect sessions; BOTTEGA_DEPTH is set`,
    )
  }
  const note = input.note.trim()
  if (!note) throw new Error(`${PLATFORM_SLUG} review read requires a non-blank --note`)
  if (containsSecretShaped(note))
    throw new RefusalError(
      refusal(
        'review.read-note-secret-shaped',
        'refusing review read because its note resembles a secret',
        {
          kind: 'edit',
          text: 'rewrite --note without the secret-shaped text, then run the review read again',
        },
      ),
    )
  const database = suppliedDatabase ?? writableDb()
  const project = projectAt(input.cwd, database)
  if (!project) throw new Error(`cannot resolve a project for ${input.cwd}`)
  deps.assertCheckout({ cwd: input.cwd, projectPath: project.path, verb: 'review read' })
  const branch = deps.runGit(input.cwd, ['branch', '--show-current'])
  if (!branch)
    throw new Error(`${PLATFORM_SLUG} review read requires a checked-out branch, not detached HEAD`)
  const caller = requireBranchRunOwner(database, project.name, branch, sessionId())
  const tip = deps.resolveCommit(input.cwd, input.sha ?? 'HEAD')
  const ancestry = isAncestor(input.cwd, tip, 'HEAD', deps.runLineageGit)
  if (ancestry.kind !== 'yes') {
    const remedy =
      ancestry.kind === 'cannot-tell' ? `; establish it with ${ancestry.establishingCommand}` : ''
    throw new Error(
      `${PLATFORM_SLUG} review read could not reconcile branch ${branch} with tip ${tip}; run ${PLATFORM_SLUG} review read from the worktree that has the branch containing that commit checked out (${PLATFORM_SLUG} tree open <run> opens one)${remedy}`,
    )
  }
  const measured = measureChangeGroup(input.cwd, project, branch, tip)
  if (!measured) throw new Error(`could not measure the change group for ${branch} at ${tip}`)
  return writeTransaction(() => {
    const row = database
      .query<
        { record_id: string },
        [
          string,
          string,
          string,
          string,
          string,
          string,
          string | null,
          string,
          number,
          string,
          string | null,
          string,
        ]
      >(
        `INSERT INTO review_read
          (record_id,project,project_record_id,branch,tip,patch_id,zero_context_patch_id,path_set,tier,note,session_id,recorded_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?) RETURNING record_id`,
      )
      .get(
        newRecordId(),
        project.name,
        project.recordId,
        branch,
        tip,
        measured.group.patchId,
        measured.group.zeroContextPatchId,
        serializePathSet(measured.group.pathSet),
        measured.tier.tier,
        note,
        caller,
        recordedAt,
      )!
    enqueueReviewRead(database, row.record_id)
    return row.record_id
  }, database)
}

export function recordArchitectReadCommand(
  argv: string[],
  flags: Flags,
  presentation: Presentation,
): void {
  if (argv.length !== 2)
    throw new Error(`${PLATFORM_SLUG} review read [--cwd <tree>] [--sha <tip>] --note <text>`)
  const recordId = recordArchitectRead({
    cwd: resolveReviewCommandCwd(flags.flag('cwd')),
    sha: flags.flag('sha'),
    note: flags.flag('note') ?? '',
  })
  presentation.log(`recorded architect review read ${recordId}`)
}
