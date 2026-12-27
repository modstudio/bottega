// concern: pull-request merge proof facts
/** Composes the merge proof from release policy and adapter facts. */

import type { Database } from 'bun:sqlite'
import type { MergeProofInput, PullRequestCheck } from './merge-decision.ts'

export type MergeProofSourceAdapter = {
  checks(cwd: string, number: number): PullRequestCheck[]
  passingGate(headCommit: string, cwd: string, database: Database): number | null
  landingState(
    cwd: string,
    headCommit: string,
    landingBranch: string,
  ): { remoteLandingTip: string; mergeBase: string }
}

export type MergeProofFactsAdapter = {
  checks(number: number): PullRequestCheck[]
  currentHeadCommit(number: number): string
  passingGate(headCommit: string): number | null
  landingState(
    headCommit: string,
    landingBranch: string,
  ): { remoteLandingTip: string; mergeBase: string }
}

export function collectMergeProofFacts(
  facts: {
    number: number
    headCommit: string
    landingBranch: string
    requiredChecks: readonly string[]
    mergeQueue: boolean
  },
  adapter: MergeProofFactsAdapter,
): MergeProofInput {
  if (facts.requiredChecks.length > 0) {
    const checks = adapter.checks(facts.number)
    const currentHeadCommit = adapter.currentHeadCommit(facts.number)
    return {
      kind: 'required-checks',
      number: facts.number,
      headCommit: facts.headCommit,
      currentHeadCommit,
      requiredChecks: facts.requiredChecks,
      checks,
    }
  }
  const gateNumber = adapter.passingGate(facts.headCommit)
  if (gateNumber === null) {
    const currentHeadCommit = adapter.currentHeadCommit(facts.number)
    return {
      kind: 'local-gate',
      number: facts.number,
      headCommit: facts.headCommit,
      currentHeadCommit,
      landingBranch: facts.landingBranch,
      mergeQueue: facts.mergeQueue,
      gate: { recorded: false },
    }
  }
  const landingState = facts.mergeQueue
    ? { remoteLandingTip: '', mergeBase: '' }
    : adapter.landingState(facts.headCommit, facts.landingBranch)
  const currentHeadCommit = adapter.currentHeadCommit(facts.number)
  return {
    kind: 'local-gate',
    number: facts.number,
    headCommit: facts.headCommit,
    currentHeadCommit,
    landingBranch: facts.landingBranch,
    mergeQueue: facts.mergeQueue,
    gate: { recorded: true, ...landingState },
  }
}
