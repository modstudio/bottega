// concern: branches
/** Guards local branch mutations against case-confusable refs. */

import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { refusal, renderRefusalLine } from '../../../shared/refusal.ts'
import { db } from '../database/db.ts'
import { git, targetGitEnvironment } from '../git/git-environment.ts'
import { RefusalError } from '../refusal-error.ts'

export type BranchRefDecision =
  | { allowed: true }
  | { allowed: false; reason: 'case-collision'; existing: string }
  | { allowed: false; reason: 'exact-missing' }

/** Decide whether an exact local branch ref may be created or deleted. */
export function decideBranchRefMutation(input: {
  operation: 'create' | 'delete'
  target: string
  localBranches: readonly string[]
}): BranchRefDecision {
  const foldedTarget = input.target.toLowerCase()
  const collision = input.localBranches.find(
    (branch) => branch !== input.target && branch.toLowerCase() === foldedTarget,
  )
  if (collision) return { allowed: false, reason: 'case-collision', existing: collision }
  if (input.operation === 'delete' && !input.localBranches.includes(input.target)) {
    return { allowed: false, reason: 'exact-missing' }
  }
  return { allowed: true }
}

type LocalBranchRef = { name: string; tip: string }

function localBranchRefs(repoRoot: string): LocalBranchRef[] {
  const output = git(
    ['for-each-ref', '--format=%(refname:strip=2)%09%(objectname)', 'refs/heads'],
    repoRoot,
  )
  return output
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [name, tip] = line.split('\t')
      if (!name || !tip) throw new Error(`invalid local branch observation: ${line}`)
      return { name, tip }
    })
}

export type BranchRefObservation = { exactTip: string | null }

/** Observe local heads once without classifying a mutation. */
export function observeBranchRef(repoRoot: string, target: string): BranchRefObservation {
  const refs = localBranchRefs(repoRoot)
  return { exactTip: refs.find((ref) => ref.name === target)?.tip ?? null }
}

export type BranchRefMutationObservation = BranchRefObservation & { decision: BranchRefDecision }

/** Observe all local heads once, preserving exact spelling and its classified tip. */
export function observeBranchRefMutation(
  repoRoot: string,
  operation: 'create' | 'delete',
  target: string,
): BranchRefMutationObservation {
  const refs = localBranchRefs(repoRoot)
  return {
    decision: decideBranchRefMutation({
      operation,
      target,
      localBranches: refs.map((ref) => ref.name),
    }),
    exactTip: refs.find((ref) => ref.name === target)?.tip ?? null,
  }
}

/** Observe local heads and apply the shared mutation decision. */
function branchRefMutationDecision(
  repoRoot: string,
  operation: 'create' | 'delete',
  target: string,
): BranchRefDecision {
  return observeBranchRefMutation(repoRoot, operation, target).decision
}

function recordedOwner(repoRoot: string, branch: string): string | null {
  const row = db()
    .query<
      { number: number; status: string; worktree: string | null },
      [string, string, string, string]
    >(
      `SELECT number,status,worktree
         FROM run
        WHERE (branch=? OR minted_branch=? OR branch_kept=?)
          AND project_record_id=(SELECT record_id FROM project WHERE path=?)
        ORDER BY CASE WHEN status IN ('running','asking') THEN 0 ELSE 1 END, number DESC
        LIMIT 1`,
    )
    .get(branch, branch, branch, repoRoot)
  if (!row) return null
  return `; recorded by run ${row.number} (${row.status})${row.worktree ? ` at tree ${row.worktree}` : ''}`
}

/** Refuse creation when another local branch differs only by case. */
export function assertBranchRefMayBeCreated(repoRoot: string, branch: string): void {
  const decision = branchRefMutationDecision(repoRoot, 'create', branch)
  if (decision.allowed) return
  if (decision.reason === 'exact-missing') return
  throw new RefusalError(
    refusal(
      'branch.create-differs-by-case',
      `refusing to create branch ${branch}: existing local branch ${decision.existing} differs only by case${recordedOwner(repoRoot, decision.existing)}`,
      {
        kind: 'edit',
        text: `use a branch name that differs from ${decision.existing} by more than case`,
      },
    ),
  )
}

/** Refuse deletion unless the exact local branch exists without a case-confusable peer. */
export function assertBranchRefDecisionMayBeDeleted(
  decision: BranchRefDecision,
  branch: string,
): void {
  if (decision.allowed) return
  if (decision.reason === 'exact-missing') {
    throw new RefusalError(
      refusal(
        'branch.delete-missing',
        `refusing to delete branch ${branch}: that exact local branch does not exist`,
        {
          kind: 'edit',
          text: `name an existing local branch, spelled exactly, instead of ${branch}`,
        },
      ),
    )
  }
  throw new RefusalError(
    refusal(
      'branch.delete-differs-by-case',
      `refusing to delete branch ${branch}: local branch ${decision.existing} differs only by case`,
      {
        kind: 'edit',
        text: `rename one of ${branch} and ${decision.existing} yourself so the names differ by more than case, then delete again`,
      },
    ),
  )
}

/** Refuse deletion unless the exact local branch exists without a case-confusable peer. */
export function assertBranchRefMayBeDeleted(repoRoot: string, branch: string): void {
  assertBranchRefDecisionMayBeDeleted(branchRefMutationDecision(repoRoot, 'delete', branch), branch)
}

/** Restore one missing branch only after applying the creation guard. */
export function restoreBranch(
  repoRoot: string,
  branch: string,
  tip: string,
): { ok: true } | { ok: false; error: string } {
  try {
    assertBranchRefMayBeCreated(repoRoot, branch)
    const observation = observeBranchRef(repoRoot, branch)
    if (observation.exactTip === tip) return { ok: true }
    if (observation.exactTip !== null) {
      return { ok: false, error: `branch already exists at ${observation.exactTip}` }
    }
  } catch (error) {
    if (error instanceof RefusalError)
      return { ok: false, error: renderRefusalLine(error.refusalDetail) }
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  const ref = `refs/heads/${branch}`
  const zero = '0000000000000000000000000000000000000000'
  // branch-ref-guard: assertBranchRefMayBeCreated
  const result = startBoundedSync(['git', 'update-ref', ref, tip, zero], {
    budget: 'git-plumbing',
    cwd: repoRoot,
    env: targetGitEnvironment(repoRoot),
  })
  return result.exitCode === 0
    ? { ok: true }
    : { ok: false, error: result.stderr.trim() || `exit ${result.exitCode}` }
}
