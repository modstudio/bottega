// concern: workflow floor evidence checkout adapter
/** Resolves checkout provenance through git and recorded landing facts. */

import type { Database } from 'bun:sqlite'
import { existsSync, statSync } from 'node:fs'
import { gitAt } from '../../../shared/git.ts'
import { isAncestor } from '../lineage/lineage-git.ts'
import { projectAt, projectByName } from '../project/projects.ts'
import { checkoutLanding } from './workflow-checkout-landing.ts'
import { type CheckoutResolution, decideCheckoutAnswer } from './workflow-checkout-refusal.ts'

export function gitText(cwd: string, args: string[]): string | null {
  try {
    const result = gitAt(cwd, args)
    return result.code === 0 ? result.stdout.trim() : null
  } catch {
    return null
  }
}

function gitOk(cwd: string, args: string[]): boolean {
  try {
    return gitAt(cwd, args).code === 0
  } catch {
    return false
  }
}

function commitExists(cwd: string, ref: string): boolean {
  return gitOk(cwd, ['rev-parse', '--verify', `${ref}^{commit}`])
}

function ancestorOfAnyResolvedRef(cwd: string, commit: string | null, refs: string[]): boolean {
  if (!commit) return false
  for (const ref of refs) {
    if (!commitExists(cwd, ref)) continue
    const answer = isAncestor(cwd, commit, ref)
    if (answer.kind === 'yes') return true
    if (answer.kind === 'cannot-tell')
      throw new Error(`${answer.reason}; establish it with ${answer.establishingCommand}`)
  }
  return false
}

function cwdProject(
  cwd: string,
  identity: { project: string; worktree: string | null },
  d: Database,
): string | null {
  const at = projectAt(cwd, d)?.name ?? null
  if (at) return at
  const tree = identity.worktree
  if (tree && (cwd === tree || cwd.startsWith(`${tree}/`))) return identity.project
  return null
}

export function productionResolveCheckout(
  cwd: string,
  headCommit: string | null,
  expectedBranch: string | null,
  identity: { project: string; worktree: string | null },
  d: Database,
): CheckoutResolution {
  const registered = projectByName(identity.project, d)
  const answer = decideCheckoutAnswer({
    recordedCwd: cwd,
    recordedCwdIsDirectory: existsSync(cwd) && statSync(cwd).isDirectory(),
    mainCheckoutPath: registered?.path ?? null,
  })
  if ('refusal' in answer) throw new Error(answer.refusal)
  const checkout = answer.checkoutPath
  const project = cwdProject(checkout, identity, d)
  const landingBranch = registered?.settings.trunk ?? 'main'
  const branchRefs = expectedBranch ? [expectedBranch, `origin/${expectedBranch}`] : []
  const trunkRefs = [`origin/${landingBranch}`, landingBranch]
  const commitIsAncestorOfAnyRef = (commit: string | null, refs: string[]): boolean =>
    ancestorOfAnyResolvedRef(checkout, commit, refs)
  const headIsTipOrAncestor = commitIsAncestorOfAnyRef(headCommit, branchRefs)
  const headIsOnTrunk = commitIsAncestorOfAnyRef(headCommit, trunkRefs)
  const branchTipIsOnTrunk = branchRefs.some(
    (ref) => commitExists(checkout, ref) && commitIsAncestorOfAnyRef(ref, trunkRefs),
  )
  const landing =
    headIsTipOrAncestor && !headIsOnTrunk
      ? { commit: null, recordedTip: null }
      : checkoutLanding(identity.project, expectedBranch, d)
  const landingCommit = landing.commit
  const landingCommitAvailable = Boolean(
    landingCommit && gitOk(checkout, ['cat-file', '-e', `${landingCommit}^{commit}`]),
  )
  const landingIsHeadOrAncestor = landingCommitAvailable
    ? Boolean(
        landingCommit &&
          headCommit &&
          (() => {
            const answer = isAncestor(checkout, landingCommit, headCommit)
            if (answer.kind === 'cannot-tell')
              throw new Error(`${answer.reason}; establish it with ${answer.establishingCommand}`)
            return answer.kind === 'yes'
          })(),
      )
    : undefined
  const recordedLandingTip = landing.recordedTip
  const headIsRecordedTipOrAncestor = Boolean(
    headCommit &&
      recordedLandingTip &&
      commitIsAncestorOfAnyRef(headCommit, [recordedLandingTip]),
  )
  const landingIsOnTrunk = Boolean(
    landingCommitAvailable && commitIsAncestorOfAnyRef(landingCommit, trunkRefs),
  )
  return {
    project,
    checkoutPath: checkout,
    headIsTipOrAncestor,
    headIsOnTrunk,
    branchTipIsOnTrunk,
    landingCommit,
    landingIsHeadOrAncestor,
    landingBranch,
    recordedLandingTip,
    headIsRecordedTipOrAncestor,
    landingIsOnTrunk,
  }
}
