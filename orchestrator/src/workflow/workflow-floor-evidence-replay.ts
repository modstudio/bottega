// concern: workflows
/** Replays process and network floor facts without holding the store write lock. */

import type { Database } from 'bun:sqlite'
import type { PullRequestView } from '../branch/pull-request-view.ts'
import type { CheckoutResolution } from './workflow-checkout-refusal.ts'
import type {
  ChangeBuiltEvidence,
  DispatchWaiverEvidence,
} from './workflow-dispatch-waiver-evidence.ts'
import type { HubTaskRead } from './workflow-floor-task-read.ts'
import type { ReviewOwedFloorDecision } from './workflow-review-owed-decision.ts'
import type { NoteFloorEvidence } from './workflow-task-open-with-notes-floor.ts'

export type FloorEvidencePorts = {
  readTask?: (key: string, options: { fresh: true }) => HubTaskRead
  readTaskDocument?: (
    value: string,
    scope: { project: string; recordId?: string },
  ) => Promise<{ id: string; label: string; task_record_id: string; updated_at: string } | null>
  readNote?: (
    project: string,
    reference: string,
  ) => Promise<Pick<
    NoteFloorEvidence,
    'recordId' | 'label' | 'promotedTask' | 'staleAt' | 'writtenAt'
  > | null>
  listPromotedNotes?: (
    project: string,
    taskKey: string,
  ) => Promise<Pick<NoteFloorEvidence, 'recordId' | 'label' | 'staleAt'>[]>
  resolveCheckout?: (
    cwd: string,
    headCommit: string | null,
    expectedBranch: string | null,
  ) => CheckoutResolution
  viewPullRequest?: (project: string, reference: number | string) => PullRequestView
  readOriginUrl?: (project: string) => string | null
  resolveCommit?: (checkout: string, reference: string) => string
  resolveTreeCommit?: (worktree: string) => string | null
  reviewOwed?: (
    project: string,
    args: Record<string, string>,
    cursorRunBranch?: string | null,
  ) => ReviewOwedFloorDecision | Promise<ReviewOwedFloorDecision>
  noAcceptedFindings?: (
    project: string,
    args: Record<string, string>,
    database: Database,
    runBranch: string | null,
  ) => DispatchWaiverEvidence
  changeBuilt?: (
    project: string,
    args: Record<string, string>,
    database: Database,
    runBranch: string | null,
  ) => ChangeBuiltEvidence
}

export const MAX_FLOOR_EVIDENCE_REPLAY_ROUNDS = 16

type ExternalPort = keyof FloorEvidencePorts
type RecordedCall = { ok: true; value: unknown } | { ok: false; error: unknown }
type MissingCall = {
  port: ExternalPort
  args: unknown[]
  run(): unknown
}

const REPLAY = Symbol('floor-evidence-replay')
type ReplayContext = {
  real: FloorEvidencePorts
  memo: Map<string, RecordedCall>
}
type ReplayingPorts = FloorEvidencePorts & { [REPLAY]?: ReplayContext }

class FloorEvidencePortMiss extends Error {
  readonly call: MissingCall

  constructor(call: MissingCall) {
    super(`missing floor evidence for ${String(call.port)}`)
    this.call = call
  }
}

export function rethrowFloorEvidencePortMiss(error: unknown): void {
  if (error instanceof FloorEvidencePortMiss) throw error
}

function callKey(port: ExternalPort, args: unknown[]): string {
  return JSON.stringify([port, args])
}

function replayCall(
  context: ReplayContext,
  port: ExternalPort,
  fallback: ((...args: never[]) => unknown) | undefined,
  args: unknown[],
): unknown {
  const key = callKey(port, args)
  const recorded = context.memo.get(key)
  if (recorded) {
    if (recorded.ok) return recorded.value
    throw recorded.error
  }
  const real = context.real[port] ?? fallback
  if (!real) throw new Error(`floor evidence port ${String(port)} has no implementation`)
  throw new FloorEvidencePortMiss({
    port,
    args,
    run: () => Reflect.apply(real, undefined, args),
  })
}

function replayingPorts(real: FloorEvidencePorts, memo: Map<string, RecordedCall>): ReplayingPorts {
  const context: ReplayContext = { real, memo }
  const wrapped: ReplayingPorts = { ...real, [REPLAY]: context }
  for (const port of [
    'readTask',
    'readTaskDocument',
    'readNote',
    'listPromotedNotes',
    'resolveCheckout',
    'viewPullRequest',
    'resolveCommit',
    'resolveTreeCommit',
    'reviewOwed',
    'noAcceptedFindings',
    'changeBuilt',
  ] as const) {
    if (real[port]) {
      Object.assign(wrapped, {
        [port]: (...args: unknown[]) => replayCall(context, port, undefined, args),
      })
    }
  }
  return wrapped
}

export function invokeFloorEvidencePort<Name extends ExternalPort>(
  ports: FloorEvidencePorts,
  port: Name,
  fallback: NonNullable<FloorEvidencePorts[Name]>,
  ...args: Parameters<NonNullable<FloorEvidencePorts[Name]>>
): ReturnType<NonNullable<FloorEvidencePorts[Name]>> {
  const context = (ports as ReplayingPorts)[REPLAY]
  if (context)
    return replayCall(context, port, fallback as (...args: never[]) => unknown, args) as ReturnType<
      NonNullable<FloorEvidencePorts[Name]>
    >
  const implementation = (ports[port] ?? fallback) as NonNullable<FloorEvidencePorts[Name]>
  return Reflect.apply(implementation, undefined, args) as ReturnType<
    NonNullable<FloorEvidencePorts[Name]>
  >
}

export async function withReplayedFloorEvidenceAsync<T>(
  ports: FloorEvidencePorts,
  transaction: (ports: FloorEvidencePorts) => Promise<T>,
): Promise<T> {
  const memo = new Map<string, RecordedCall>()
  for (let round = 1; round <= MAX_FLOOR_EVIDENCE_REPLAY_ROUNDS; round += 1) {
    try {
      return await transaction(replayingPorts(ports, memo))
    } catch (error) {
      if (!(error instanceof FloorEvidencePortMiss)) throw error
      if (round === MAX_FLOOR_EVIDENCE_REPLAY_ROUNDS) {
        throw new Error(
          `floor evidence replay exhausted after ${MAX_FLOOR_EVIDENCE_REPLAY_ROUNDS} rounds; ` +
            `still missing ${String(error.call.port)}(${error.call.args.map(String).join(', ')})`,
        )
      }
      try {
        memo.set(callKey(error.call.port, error.call.args), { ok: true, value: error.call.run() })
      } catch (portError) {
        memo.set(callKey(error.call.port, error.call.args), { ok: false, error: portError })
      }
    }
  }
  throw new Error('floor evidence replay stopped without a result')
}
