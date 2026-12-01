// concern: release-decision
/** Pure release policy over checkout, ancestry, lock, rung, and post-deploy facts. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { type Refusal, refusal, renderRefusal, uncodedRefusal } from '../../../shared/refusal.ts'
import { RELEASE_TAG_SHAPE, releaseTagVersion } from '../../../shared/release-tag.ts'
import { redactSecretShaped } from '../../../shared/secret-shaped.ts'

export type ReleaseRuntimeConfigGuardDecision =
  | { action: 'run' }
  | { action: 'skip'; message: string }
  | { action: 'fail'; message: string }

/** Run the binary guard only under its pinned compiler, and fail closed when CI requires it. */
export function releaseRuntimeConfigGuardDecision(
  localBunVersion: string | null,
  pinnedBunVersion: string,
  requirePinnedBun: boolean,
): ReleaseRuntimeConfigGuardDecision {
  if (localBunVersion === null) {
    if (requirePinnedBun) {
      return {
        action: 'fail',
        message: renderRefusal(
          refusal(
            'release.pinned-bun-missing',
            `release binary runtime-config guard requires pinned Bun ${pinnedBunVersion}, but no bun was found on PATH`,
            {
              kind: 'edit',
              text: `install the Bun named in .bun-version (${pinnedBunVersion}) and retry`,
            },
          ),
        ),
      }
    }
    return {
      action: 'skip',
      message:
        'release binary runtime-config guard skipped: no bun was found on PATH; .github/workflows/release.yml runs it with the pinned Bun',
    }
  }
  if (localBunVersion === pinnedBunVersion) return { action: 'run' }
  if (requirePinnedBun) {
    return {
      action: 'fail',
      message: renderRefusal(
        uncodedRefusal(
          `release binary runtime-config guard requires pinned Bun ${pinnedBunVersion}, received local Bun ${localBunVersion}`,
          {
            kind: 'edit',
            text: `install the Bun named in .bun-version (${pinnedBunVersion}) and retry`,
          },
        ),
      ),
    }
  }
  return {
    action: 'skip',
    message: `release binary runtime-config guard skipped: local Bun ${localBunVersion} does not match pinned Bun ${pinnedBunVersion}; .github/workflows/release.yml runs it with the pinned Bun`,
  }
}

const RELEASE_ENVIRONMENT_NAMES = [
  'BOTTEGA_RELEASE_PROJECT',
  'BOTTEGA_RELEASE_RUNG',
  'BOTTEGA_RELEASE_COMMIT',
  'BOTTEGA_RELEASE_ROLLBACK',
] as const

/** Keep release identity out of every child process except the registered deploy command. */
export function releaseProcessEnvironment(
  base: Record<string, string | undefined>,
  release?: Record<string, string>,
): Record<string, string | undefined> {
  const environment = { ...base }
  for (const name of RELEASE_ENVIRONMENT_NAMES) delete environment[name]
  return { ...environment, ...release }
}

export type TagRungLiveDecisionInput = {
  rung: string
  tagCommit: string
  probe: { commit: string } | { error: string }
  liveContainsTag: boolean
  tagContainsLive: boolean
  requiringPaths: readonly string[]
}

export type ReleaseRungCoverageFacts = {
  liveCommit: string | null
  liveContainsTarget: boolean
  targetContainsLive: boolean
  requiredSinceLive: boolean
}

/** Decide whether a rung's live commit covers a target without requiring a newer deployment. */
export function releaseRungCoversTarget(facts: ReleaseRungCoverageFacts): boolean {
  return Boolean(
    facts.liveCommit &&
      (facts.liveContainsTarget || (facts.targetContainsLive && facts.requiredSinceLive === false)),
  )
}

/** Decide whether one hosted rung is sufficiently live for a release tag. */
export function tagRungLiveDecision(input: TagRungLiveDecisionInput): Decision {
  const remedy =
    `deploy the rung with ${PLATFORM_SLUG} release run ${PLATFORM_SLUG} --rung ${input.rung} --at ${input.tagCommit}, ` +
    `or land with ${PLATFORM_SLUG} pr merge <number> --release-required`
  if ('error' in input.probe) {
    return {
      ok: false,
      message:
        `release tag refused for rung ${input.rung}: live commit unknown (${input.probe.error}); ` +
        `requiring paths: unknown; ${remedy}`,
    }
  }
  if (
    releaseRungCoversTarget({
      liveCommit: input.probe.commit,
      liveContainsTarget: input.liveContainsTag,
      targetContainsLive: input.tagContainsLive,
      requiredSinceLive: input.requiringPaths.length > 0,
    })
  )
    return { ok: true }
  const paths = input.requiringPaths.length > 0 ? input.requiringPaths.join(', ') : '(none)'
  const relationship = input.tagContainsLive
    ? `does not contain tag commit ${input.tagCommit}`
    : `is unrelated to or diverged from tag commit ${input.tagCommit}`
  return {
    ok: false,
    message:
      `release tag refused for rung ${input.rung}: live commit ${input.probe.commit} ${relationship}; ` +
      `requiring paths: ${paths}; ${remedy}`,
  }
}

export type TrackedReleaseRung = {
  name: string
  branch: string
  live: string
  idleMs?: number
  totalMs?: number
  requiredWhenChanged?: readonly string[]
  entryPoints?: readonly string[]
  onDemand?: boolean
}

export type TrackedReleaseRungs = { rungs: TrackedReleaseRung[] }

export type ReleaseRungsDriftDecision =
  | { status: 'match'; message: string }
  | { status: 'different'; message: string }
  | { status: 'unverified'; message: string }

/** Compare plain snapshot values, retaining an unavailable register as a distinct outcome. */
export function releaseRungsDriftDecision(
  tracked: TrackedReleaseRungs,
  register: { ok: true; rungs: TrackedReleaseRungs } | { ok: false; error: string },
): ReleaseRungsDriftDecision {
  if (!register.ok) {
    return {
      status: 'unverified',
      message: `release rungs comparison was not run because the project register could not be read: ${register.error}`,
    }
  }
  if (JSON.stringify(tracked) === JSON.stringify(register.rungs)) {
    return { status: 'match', message: 'tracked release rungs match the project register' }
  }
  return {
    status: 'different',
    message: `tracked release rungs differ from the project register; run ${PLATFORM_SLUG} release rungs --write, then retry`,
  }
}

/** Identify the release and checked candidate to the registered deploy command. */
export function releaseCommandEnvironment(
  project: string,
  rung: string,
  candidate: string,
  rollback: boolean,
): Record<string, string> {
  const environment = {
    [RELEASE_ENVIRONMENT_NAMES[0]]: project,
    [RELEASE_ENVIRONMENT_NAMES[1]]: rung,
    [RELEASE_ENVIRONMENT_NAMES[2]]: candidate,
  }
  return rollback ? { ...environment, [RELEASE_ENVIRONMENT_NAMES[3]]: '1' } : environment
}

/** Redact the whole capture before taking a tail so a secret cannot straddle its boundary. */
export function releaseCapturedText(text: string, knownCommits: readonly string[] = []): string {
  return redactSecretShaped(text, { knownCommits }).text
}

export function releaseReasonDecision(
  field: 'rollback' | 'behind-trunk' | 'redeploy',
  reason: string | undefined,
  secretShaped: boolean,
): Decision {
  if (secretShaped) {
    return {
      ok: false,
      message: `${field} reason contains secret-shaped text; restate the reason without the credential, then retry`,
    }
  }
  if (field === 'redeploy' && reason !== undefined && !reason.trim()) {
    return {
      ok: false,
      message: 'redeploy reason must be non-empty; pass --redeploy "<reason>"',
    }
  }
  return { ok: true }
}

export type CheckoutFacts = {
  returnToTrunkCommand: string
  branch: string
  requiredBranch: string
  trunk: string
  dirty: boolean
  head: string
  remoteHead: string
  ahead: number
  behind: number
}

export type Decision = { ok: true } | { ok: false; message: string }

export type ReleaseCheckoutTransitionDecision =
  | { ok: true; switchToRung: boolean; fastForward: boolean; restoreToTrunk: boolean }
  | { ok: false; message: string }

export const RELEASE_CHECKOUT_DIRTY_REFUSAL =
  'release checkout is dirty; commit or discard its changes, then retry'

/** Decide how a release-command checkout moves from its landing branch to its rung. */
export function releaseCheckoutTransitionDecision(facts: {
  returnToTrunkCommand: string
  current: string
  trunk: string
  rungBranch: string
  dirty: boolean
}): ReleaseCheckoutTransitionDecision {
  if (facts.rungBranch === facts.trunk) {
    return { ok: true, switchToRung: false, fastForward: false, restoreToTrunk: false }
  }
  if (facts.current !== facts.trunk && facts.current !== facts.rungBranch) {
    return {
      ok: false,
      message: `registered main checkout is on ${facts.current || 'detached HEAD'}, not its landing branch ${facts.trunk}; run ${facts.returnToTrunkCommand}, then retry`,
    }
  }
  if (facts.dirty) {
    return { ok: false, message: RELEASE_CHECKOUT_DIRTY_REFUSAL }
  }
  return {
    ok: true,
    switchToRung: facts.current === facts.trunk,
    fastForward: true,
    restoreToTrunk: true,
  }
}

export type ReleaseCheckoutOutcomeDecision =
  | { ok: true; warning: string | null }
  | { ok: false; message: string }

/** Compose the release body and checkout-restoration outcomes without hiding either failure. */
export function releaseCheckoutOutcomeDecision(facts: {
  failure: string | null
  warning: string | null
  restoreWarning: string | null
  restoreBreach?: string | null
}): ReleaseCheckoutOutcomeDecision {
  if (facts.failure !== null) {
    return {
      ok: false,
      message: [facts.failure, facts.restoreWarning, facts.restoreBreach]
        .filter((value): value is string => typeof value === 'string')
        .join('; '),
    }
  }
  if (facts.restoreBreach) {
    return {
      ok: false,
      message: `release steps completed; ${facts.restoreBreach}`,
    }
  }
  return {
    ok: true,
    warning:
      [facts.warning, facts.restoreWarning]
        .filter((value): value is string => value !== null)
        .join('; ') || null,
  }
}

export type CiDeployWaitDecision = 'matched' | 'keep-waiting' | 'timed-out'

/** Decide the next action after one CI-deployed rung live reading. */
export function ciDeployWaitDecision(facts: {
  candidateIsLiveAncestor: boolean
  elapsedMs: number
  waitMs: number
}): CiDeployWaitDecision {
  if (facts.candidateIsLiveAncestor) return 'matched'
  return facts.elapsedMs >= facts.waitMs ? 'timed-out' : 'keep-waiting'
}

export type CiDeployWaitOutcome = {
  ledgerResult: { exitCode: number; output: string }
  outputTail: string
  liveAfter: string
  liveMatchesCandidate: boolean
  warning: null
}

/** Map a terminal CI live wait to the fields shared by the ledger and release result. */
export function ciDeployWaitOutcome(facts: {
  decision: Exclude<CiDeployWaitDecision, 'keep-waiting'>
  rung: string
  candidate: string
  live: string
  elapsedMs: number
}): CiDeployWaitOutcome {
  const matched = facts.decision === 'matched'
  const elapsed = `${Math.ceil(facts.elapsedMs / 1_000)} seconds`
  const output = matched
    ? `live commit ${facts.live} contains CI release candidate ${facts.candidate} after ${elapsed}`
    : `timed out after ${elapsed} waiting for rung ${facts.rung} live commit to contain CI release candidate ${facts.candidate}`
  return {
    ledgerResult: { exitCode: matched ? 0 : 1, output },
    outputTail: output,
    liveAfter: facts.live,
    liveMatchesCandidate: matched,
    warning: null,
  }
}

type ReleaseRungForRemedy = {
  name: string
  liveVersion?: { command: string; file: string; key: string }
  [field: string]: unknown
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/** Name the register edit that makes a rung without a live probe provable. */
export function unprovableReleaseRungMessage(
  platformSlug: string,
  project: string,
  rung: string,
  branch: string,
  rungs: readonly ReleaseRungForRemedy[],
): string {
  const declared = rungs.some((candidate) => candidate.name === rung)
  if (!declared) {
    const patch = JSON.stringify({
      release: {
        rungs: [
          ...rungs,
          {
            name: rung,
            branch,
            live: '<command that prints the deployed commit sha>',
          },
        ],
      },
    })
    return `release rung ${rung} is required but the register does not declare it; declare it in release.rungs with its branch and a live probe through ${platformSlug} project set ${project} --settings ${shellQuote(patch)}, then retry`
  }
  const replacement = rungs.map((candidate) =>
    candidate.name === rung
      ? { ...candidate, live: '<command that prints the deployed commit sha>' }
      : candidate,
  )
  const patch = JSON.stringify({ release: { rungs: replacement } })
  const condition = rungs.find((candidate) => candidate.name === rung)?.deploy
    ? `release rung ${rung} declares a deploy command but no live probe and cannot be proved`
    : `release rung ${rung} declares neither a deploy command nor a live probe and cannot be proved`
  return `${condition}; declare live or liveVersion so its probe prints the commit the running deployment was built from, not a reachability check, with: ${platformSlug} project set ${project} --settings ${shellQuote(patch)}, then retry`
}

/** Refuse a selected release rung until it can prove liveness by observation. */
export function releaseRungProofRefusal(
  platformSlug: string,
  project: string,
  rung: string,
  branch: string,
  rungs: readonly ReleaseRungForRemedy[],
): string | null {
  const selected = rungs.find((candidate) => candidate.name === rung)
  if (selected?.live || selected?.liveVersion) return null
  return unprovableReleaseRungMessage(platformSlug, project, rung, branch, rungs)
}

export type TrunkFreshnessDecision =
  | { ok: true; overrideReason: string | null }
  | { ok: false; refusal: Refusal }

/** Refuse only when a production branch has promoted nothing from trunk since its prior release. */
export function trunkFreshnessDecision(facts: {
  trunk: string
  rungBranch: string
  candidateTrunkBase: string | null
  previousTrunkBase: string | null
  commitsBehind: number
  overrideReason?: string
  rollback: boolean
}): TrunkFreshnessDecision {
  const reason = facts.overrideReason?.trim() || null
  if (
    facts.rungBranch === facts.trunk ||
    facts.previousTrunkBase === null ||
    facts.candidateTrunkBase !== facts.previousTrunkBase ||
    facts.commitsBehind === 0 ||
    facts.rollback
  ) {
    return { ok: true, overrideReason: reason }
  }
  if (reason) return { ok: true, overrideReason: reason }
  return {
    ok: false,
    refusal: refusal(
      'release.behind-trunk',
      `release refused: ${facts.trunk} trunk base ${facts.candidateTrunkBase} is unchanged since the last successful ${facts.rungBranch} release; ${facts.trunk} has ${facts.commitsBehind} commits beyond that shared base not promoted into ${facts.rungBranch}; promote ${facts.trunk} into ${facts.rungBranch}, then retry, or, for an intentional hotfix, pass --behind-trunk "<reason>" to deploy ${facts.rungBranch} as it is`,
    ),
  }
}

/** Require the checkout's reported version to be the version named by the release tag. */
export function releaseTagVersionDecision(reportedVersion: string, tag: string): Decision {
  const taggedVersion = releaseTagVersion(tag)
  if (taggedVersion === null) {
    return {
      ok: false,
      message: `release tag ${tag} must match ${RELEASE_TAG_SHAPE}`,
    }
  }
  if (taggedVersion === reportedVersion) return { ok: true }
  return {
    ok: false,
    message: `reported version ${reportedVersion} does not match release tag ${tag}; change package.json before tagging`,
  }
}

export function checkoutReleaseDecision(facts: CheckoutFacts): Decision {
  if (facts.branch !== facts.requiredBranch) {
    return {
      ok: false,
      message: `the release did not move the registered main checkout; it is on ${facts.branch || 'detached HEAD'}, not its landing branch ${facts.trunk}; run ${facts.returnToTrunkCommand}, then retry`,
    }
  }
  if (facts.dirty) {
    return { ok: false, message: RELEASE_CHECKOUT_DIRTY_REFUSAL }
  }
  if (facts.behind > 0 || facts.ahead > 0 || facts.head !== facts.remoteHead) {
    const position = [
      facts.behind > 0 ? `behind by ${facts.behind}` : '',
      facts.ahead > 0 ? `ahead by ${facts.ahead}` : '',
    ]
      .filter(Boolean)
      .join(' and ')
    return {
      ok: false,
      message: `release checkout is ${position || 'not level'} with origin/${facts.requiredBranch} (${facts.head} != ${facts.remoteHead}); update it to exactly origin/${facts.requiredBranch}, then retry`,
    }
  }
  return { ok: true }
}

export type ForwardDecision =
  | { ok: true; rollback: boolean; reason: string | null; baseline: boolean }
  | { ok: false; refusal: Refusal }
  | { ok: false; message: string }

export function releaseAncestryFromExitCode(exitCode: number): boolean | null {
  if (exitCode === 0) return true
  if (exitCode === 1) return false
  return null
}

export function forwardReleaseDecision(facts: {
  candidate: string
  live: string | null
  liveIsAncestor: boolean | null
  rollbackReason?: string
}): ForwardDecision {
  if (facts.live === null) return { ok: true, rollback: false, reason: null, baseline: true }
  if (facts.liveIsAncestor === null) {
    return {
      ok: false,
      message: `cannot determine whether live commit ${facts.live} is an ancestor of ${facts.candidate}; fetch ${facts.live} into the registered checkout, then retry`,
    }
  }
  if (facts.liveIsAncestor === true)
    return { ok: true, rollback: false, reason: null, baseline: false }
  const reason = facts.rollbackReason?.trim()
  if (reason) return { ok: true, rollback: true, reason, baseline: false }
  return {
    ok: false,
    refusal: refusal(
      'release.rollback-required',
      `release would move backward from ${facts.live} to ${facts.candidate}; retry with --rollback "<reason>" for a deliberate rollback`,
    ),
  }
}

/** Skip only when this candidate is the rung's newest confirmed-live release. */
export function alreadyLiveReleaseDecision(facts: {
  liveCommit: string | null
  candidateIsLiveAncestor: boolean
  commitsBehindTrunk: number
  redeployReason?: string
  rollbackReason?: string
}): { alreadyLive: boolean; landingAhead: boolean } {
  const alreadyLive =
    releaseRungCoversTarget({
      liveCommit: facts.liveCommit,
      liveContainsTarget: facts.candidateIsLiveAncestor,
      targetContainsLive: false,
      requiredSinceLive: false,
    }) &&
    facts.redeployReason === undefined &&
    facts.rollbackReason === undefined
  return { alreadyLive, landingAhead: alreadyLive && facts.commitsBehindTrunk > 0 }
}

/** Decide whether release evidence proves the merge is deployed on this rung. */
export function releaseProofDecision(facts: {
  exitCode: number | null
  liveMatchesCandidate: boolean | null
  candidateContainsMerge: boolean
}): boolean {
  if (facts.exitCode !== 0 || !facts.candidateContainsMerge) return false
  return facts.liveMatchesCandidate === true
}

/** Map a release ledger row to proof that its candidate is deployed. */
export function releaseRowProvesCandidate(
  row: {
    exit_code: number | null
    live_matches_candidate: number | null
    candidate_commit: string
  },
  deployed: string,
): boolean {
  return releaseProofDecision({
    exitCode: row.exit_code,
    liveMatchesCandidate:
      row.live_matches_candidate === null ? null : row.live_matches_candidate === 1,
    candidateContainsMerge: row.candidate_commit === deployed,
  })
}

export function releaseLockDecision(
  holder: { session: string | null; since: string } | null,
): Decision {
  if (!holder) return { ok: true }
  return {
    ok: false,
    message: `another release holds this project lock (session ${holder.session ?? 'unknown'}, started ${holder.since}); wait for that release to finish, then retry`,
  }
}

export function selectReleaseRung<T extends { name: string; deploy?: string }>(
  rungs: T[],
  requested?: string,
): T | { refusal: string } {
  if (requested) {
    const rung = rungs.find((candidate) => candidate.name === requested)
    return (
      rung ?? {
        refusal: `no release rung ${requested}; registered rungs: ${rungs.map((r) => r.name).join(', ') || '(none)'}`,
      }
    )
  }
  const deployable = rungs.filter((rung) => rung.deploy)
  if (deployable.length === 1) return deployable[0]!
  return {
    refusal: `--rung is required because the registered rungs are ${rungs.map((r) => `${r.name}${r.deploy ? ' (deploy)' : ' (CI on push)'}`).join(', ') || '(none)'}; choose a named rung with --rung <name>`,
  }
}
