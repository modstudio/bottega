// concern: pull-request create outcome
/** Decides the result of creating or rediscovering a pull request from gathered facts. */

import { type Refusal, refusal } from '../../../shared/refusal.ts'
import type { MergeabilityDecision } from './mergeability-decision.ts'

export type CreateOutcomePullRequest = {
  number: number
  url: string
  mergeability: MergeabilityDecision
}

export type PullRequestState = 'OPEN' | 'MERGED' | 'CLOSED'

export function decideBranchPullRequest<
  PullRequest extends {
    state: PullRequestState
    headRefOid: string
    url: string
  },
>(found: PullRequest | null, tip: string, platformSlug: string) {
  if (found?.state === 'OPEN') return { kind: 'open' as const, pullRequest: found }
  if (!found || found.headRefOid !== tip) return { kind: 'none' as const }

  const output = `pull request already ${found.state.toLowerCase()}: ${found.url}`
  return {
    kind: 'settled' as const,
    output,
    refusal:
      found.state === 'CLOSED'
        ? refusal('pull-request.already-closed', output, {
            kind: 'edit',
            text: `reopen the pull request or commit the next change, then rerun ${platformSlug} pr create`,
          })
        : null,
  }
}

export type PullRequestCreateResult = {
  stdout: string
  failure: string | null
}

export type CreateOutcomeDecision = {
  refusal: Refusal | null
  output: string
  finalizePullRequestNumber: number | null
}

export function decideCreateOutcome(input: {
  existing: CreateOutcomePullRequest | null
  createResult: PullRequestCreateResult | null
  created: CreateOutcomePullRequest | null
  branch: string
  platformSlug: string
}): CreateOutcomeDecision {
  if (input.existing) {
    const output = `pull request already exists for ${input.branch}: ${input.existing.url}; gh pr create was not run`
    return {
      refusal: null,
      output: pullRequestOutput(output, input.existing),
      finalizePullRequestNumber: input.existing.number,
    }
  }

  if (!input.createResult) {
    return {
      refusal: refusal('pull-request.create-not-run', 'gh pr create was not run', {
        kind: 'edit',
        text: `rerun ${input.platformSlug} pr create`,
      }),
      output: '',
      finalizePullRequestNumber: null,
    }
  }

  if (input.createResult.failure !== null) {
    return {
      refusal: refusal(
        'pull-request.create-failed',
        `gh pr create failed: ${input.createResult.failure}`,
        {
          kind: 'edit',
          text: `fix the reported GitHub condition, then rerun ${input.platformSlug} pr create`,
        },
      ),
      output: '',
      finalizePullRequestNumber: null,
    }
  }

  if (!input.created) {
    const unresolved = `gh pr view ${input.branch} could not resolve the created pull request; mergeability was not checked and the triage intent remains pending; rerun ${input.platformSlug} pr create to record it`
    return {
      refusal: null,
      output: input.createResult.stdout
        ? `${input.createResult.stdout}\n${unresolved}`
        : unresolved,
      finalizePullRequestNumber: null,
    }
  }

  return {
    refusal: null,
    output: pullRequestOutput(input.createResult.stdout, input.created),
    finalizePullRequestNumber: input.created.number,
  }
}

function pullRequestOutput(output: string, pullRequest: CreateOutcomePullRequest): string {
  const primary = output || pullRequest.url
  return pullRequest.mergeability.kind === 'report'
    ? `${primary}\n${pullRequest.mergeability.message}`
    : primary
}
