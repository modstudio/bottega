// concern: canon-mirror port
/** Declares the synchronous repository port used by canon mirror publication. */

import type { CloseOutResult } from '../close/close-out.ts'
import type { CloseOutPreparation } from '../close/close-out-preparation.ts'
import type { Project } from '../project/projects.ts'
import type { acquireRunLease } from '../run/run-lease.ts'
import type { VersionedReviewFunnelPolicy } from './canon-mirror-authoritative-snapshot.ts'
import type { ChecksState } from './canon-mirror-merge-decision.ts'

export type CanonMirrorPullRequest = {
  number: number
  url: string
  headSha: string
  headRef?: string
  baseRef?: string
  checks: ChecksState
}

export type CanonMirrorPort = {
  acquireLease(runId: string): ReturnType<typeof acquireRunLease>
  fetch(project: Project): void
  localBranch(project: Project, branch: string): boolean
  remoteBranchTip(project: Project, branch: string): string | null
  remoteTrunkTip(project: Project, trunk: string): string | null
  refTip(project: Project, ref: string): string
  treeDirty(path: string): boolean | 'indeterminate'
  unpushedCommitCount(path: string, refs: string[]): number
  resetTree(path: string, base: string): void
  lastPathCommit(path: string, base: string, file: string): { sha: string; at: string } | null
  createTree(input: {
    project: Project
    path: string
    branch: string
    base: string
    runId: string
    record(base: string): void
  }): string
  changedPaths(path: string): string[]
  stage(path: string): void
  commit(path: string, subject: string, body: string): string
  push(path: string, branch: string, expected: string | null): void
  pullRequest(path: string, branch: string): CanonMirrorPullRequest | null
  admitPullRequest(project: Project, branch: string): Promise<void>
  openPullRequest(
    path: string,
    title: string,
    bodyFile: string,
    policy: VersionedReviewFunnelPolicy,
  ): CanonMirrorPullRequest
  refreshPullRequest(
    path: string,
    number: number,
    title: string,
    bodyFile: string,
  ): CanonMirrorPullRequest
  merge(path: string, number: number, commit: string): void
  releaseBranch(project: Project, branch: string, expected: string): void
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
