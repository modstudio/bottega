// concern: canon-mirror port
/** Declares the synchronous repository port used by canon mirror publication. */

import type { CloseOutResult } from '../close/close-out.ts'
import type { CloseOutPreparation } from '../close/close-out-preparation.ts'
import type { Project } from '../project/projects.ts'
import type { PullRequestCheck } from '../pull-request/merge-decision.ts'
import type { acquireRunLease } from '../run/run-lease.ts'
import type { CanonExactCopy } from './canon-exact-copy.ts'
import type { VersionedReviewFunnelPolicy } from './canon-mirror-authoritative-snapshot.ts'

export type CanonMirrorPullRequest = {
  number: number
  url: string
  headSha: string
  headRef?: string
  baseRef?: string
}

export type CanonMirrorPort = {
  acquireLease(runId: string): ReturnType<typeof acquireRunLease>
  fetch(project: Project): void
  remoteBranchTip(project: Project, branch: string): string | null
  fetchPullRequestHead(path: string, number: number, commit: string): void
  refTip(project: Project, ref: string): string
  treeDirty(path: string): boolean | 'indeterminate'
  unpushedCommitCount(path: string, refs: string[]): number
  resetTree(path: string, base: string): void
  lastPathCommit(path: string, base: string, file: string): { sha: string; at: string } | null
  createTree(input: { project: Project; path: string; base: string; runId: string }): void
  treeHead(path: string): string
  changedPaths(path: string): string[]
  stage(path: string): void
  commit(path: string, subject: string, body: string): string
  push(path: string, branch: string, expected: string | null): void
  pullRequest(path: string, branch: string): CanonMirrorPullRequest | null
  admitPullRequest(project: Project, branch: string): Promise<void>
  openPullRequest(
    path: string,
    branch: string,
    title: string,
    bodyFile: string,
    policy: VersionedReviewFunnelPolicy,
    exact: { trunk: string; copy: () => CanonExactCopy },
  ): CanonMirrorPullRequest
  refreshPullRequest(
    path: string,
    branch: string,
    number: number,
    title: string,
    bodyFile: string,
  ): CanonMirrorPullRequest
  readChecks(path: string, number: number): PullRequestCheck[]
  enqueue(path: string, number: number, commit: string): void
  merge(path: string, number: number, commit: string, method: 'squash' | 'merge' | 'rebase'): void
  prepareRelease(): Promise<CloseOutPreparation>
  releaseRun(
    runId: string,
    preparation: CloseOutPreparation,
  ): {
    outcome: string
    detail: string
    questionRootIds?: readonly string[]
    clearedCursorClaims?: string[]
    cursorCleanup?: Promise<CloseOutResult>
  }
}
