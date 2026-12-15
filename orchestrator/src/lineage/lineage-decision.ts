// concern: lineage decision
/** Pure policy for deciding whether evidence recorded at one commit still covers another. */

export const LINEAGE_KINDS = ['release', 'review', 'gate', 'ci', 'floor', 'landing'] as const
export type LineageKind = (typeof LINEAGE_KINDS)[number]

export type LineageRelation =
  | { kind: 'same' }
  | { kind: 'target-descends' }
  | { kind: 'evidence-descends' }
  | { kind: 'same-change' }
  | { kind: 'same-tree' }
  | { kind: 'diverged' }
  | { kind: 'cannot-tell'; reason: string; establishingCommand: string }

export type CannotTell = Extract<LineageRelation, { kind: 'cannot-tell' }>
export type AncestryAnswer = { kind: 'yes' } | { kind: 'no' } | CannotTell
export type ForkPointAnswer = { kind: 'found'; commit: string } | { kind: 'unrelated' } | CannotTell

export type TrunkResolution = { kind: 'resolved' } | { kind: 'absent' } | CannotTell
export type TrunkForkPoint = { commit: string; usedRecordedFallback: boolean }
export type TrunkForkPointDecision =
  | { kind: 'selected'; value: TrunkForkPoint }
  | { kind: 'refusal'; message: string }

export type TrunkForkPointFacts = {
  trunk: TrunkResolution
  forkPoint: ForkPointAnswer | null
  trunkConfigured: boolean
  trunkName: string
  recordedBase: string
}

export type LineageAnswer =
  | { answer: 'covered'; relation: LineageRelation['kind']; reason: string }
  | { answer: 'not-covered'; relation: LineageRelation['kind']; reason: string }
  | {
      answer: 'cannot-tell'
      relation: 'cannot-tell'
      reason: string
      establishingCommand: string
    }

export type LineagePolicyFacts = {
  kind: LineageKind
  relation: LineageRelation
  /** Release-only fact: whether a path requiring this rung changed after the evidence commit. */
  requiredPathChanged?: boolean
}

export type ReleaseRungCoverageFacts = {
  liveCommit: string | null
  liveContainsTarget: boolean
  targetContainsLive: boolean
  requiredSinceLive: boolean
}

/** Compatibility-shaped release entry while callers migrate from independently gathered booleans. */
export function releaseRungCoversTarget(facts: ReleaseRungCoverageFacts): boolean {
  if (!facts.liveCommit) return false
  const relation: LineageRelation = facts.liveContainsTarget
    ? { kind: 'evidence-descends' }
    : facts.targetContainsLive
      ? { kind: 'target-descends' }
      : { kind: 'diverged' }
  return (
    decideLineage({
      kind: 'release',
      relation,
      requiredPathChanged: facts.requiredSinceLive,
    }).answer === 'covered'
  )
}

function cannotTellRefusal(answer: CannotTell): TrunkForkPointDecision {
  return {
    kind: 'refusal',
    message: `${answer.reason}; establish it with ${answer.establishingCommand}`,
  }
}

/** Decide the diff floor after Git has gathered trunk and fork-point facts. */
export function decideTrunkForkPoint(input: TrunkForkPointFacts): TrunkForkPointDecision {
  if (input.trunk.kind === 'cannot-tell') return cannotTellRefusal(input.trunk)
  if (input.trunk.kind === 'resolved' && input.forkPoint?.kind === 'cannot-tell')
    return cannotTellRefusal(input.forkPoint)
  if (input.trunk.kind === 'resolved' && input.forkPoint?.kind === 'found') {
    return {
      kind: 'selected',
      value: { commit: input.forkPoint.commit, usedRecordedFallback: false },
    }
  }
  if (input.trunkConfigured) {
    return {
      kind: 'refusal',
      message: `cannot find merge-base between the run tip and trunk ${input.trunkName}`,
    }
  }
  return {
    kind: 'selected',
    value: { commit: input.recordedBase, usedRecordedFallback: true },
  }
}

/** Map a repository relation to the deliberately distinct policy of each evidence kind. */
export function decideLineage(input: LineagePolicyFacts): LineageAnswer {
  if (input.relation.kind === 'cannot-tell') {
    return {
      answer: 'cannot-tell',
      relation: 'cannot-tell',
      reason: input.relation.reason,
      establishingCommand: input.relation.establishingCommand,
    }
  }
  if (input.relation.kind === 'same')
    return {
      answer: 'covered',
      relation: 'same',
      reason: 'evidence and target are the same commit',
    }

  if (input.kind === 'release') {
    if (input.relation.kind === 'evidence-descends') {
      return {
        answer: 'covered',
        relation: input.relation.kind,
        reason: 'the live evidence contains the target',
      }
    }
    if (input.relation.kind === 'target-descends' && input.requiredPathChanged === false) {
      return {
        answer: 'covered',
        relation: input.relation.kind,
        reason: 'the target contains the live evidence and no rung-requiring path changed',
      }
    }
    return {
      answer: 'not-covered',
      relation: input.relation.kind,
      reason:
        input.relation.kind === 'target-descends'
          ? 'a rung-requiring path changed after the live evidence'
          : 'the live evidence does not cover the target',
    }
  }

  const covered =
    input.kind === 'review'
      ? input.relation.kind === 'same-change'
      : input.kind === 'gate' || input.kind === 'ci'
        ? input.relation.kind === 'same-tree'
        : input.relation.kind === 'target-descends'
  return covered
    ? {
        answer: 'covered',
        relation: input.relation.kind,
        reason: `${input.kind} policy accepts this relation`,
      }
    : {
        answer: 'not-covered',
        relation: input.relation.kind,
        reason: `${input.kind} policy does not accept this relation`,
      }
}
