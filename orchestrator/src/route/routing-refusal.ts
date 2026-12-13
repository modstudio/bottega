// concern: routing-refusal
import { type Refusal, refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'

/** Stable cross-process names for refusals raised by routing. */
export const ROUTING_REFUSAL_ERROR_NAME = 'RoutingRefusalError'
export const AGENT_CAPACITY_ERROR_NAME = `${ROUTING_REFUSAL_ERROR_NAME}.AgentCapacityError`
export const ROUTING_REFUSAL_MARKER = ROUTING_REFUSAL_ERROR_NAME

export class RoutingRefusalError extends RefusalError {
  constructor(refusal: Refusal) {
    super(refusal)
    this.name = ROUTING_REFUSAL_ERROR_NAME
  }
}

export class AgentCapacityError extends RoutingRefusalError {
  readonly runningCounts: Readonly<Record<string, number>>

  constructor(refusal: Refusal, runningCounts: Readonly<Record<string, number>>) {
    super(refusal)
    this.name = AGENT_CAPACITY_ERROR_NAME
    this.runningCounts = runningCounts
  }
}

export const unknownAgentError = (name: string) =>
  new RoutingRefusalError(refusal('route.unknown-agent', `unknown agent "${name}"`))

export const preferredLaneCapacityWaitError = (
  capacity: string,
  runningCounts: Readonly<Record<string, number>>,
) =>
  new AgentCapacityError(
    refusal(
      'route.preferred-lane-capacity-wait',
      `${capacity}\n` +
        'invariant: a preferred local lane waits at its declared capacity instead of silently spending another lane',
      { kind: 'edit', text: 'wait for the named runs or pass --no-wait-capacity' },
    ),
    runningCounts,
  )

export const noEligibleAgentError = (condition: string) =>
  new RoutingRefusalError(refusal('route.no-eligible-agent', condition))

export const constraintsLeaveNoAgentError = (condition: string) =>
  new RoutingRefusalError(refusal('route.constraints-leave-no-agent', condition))

export const namedAgentAtCapacityError = (
  condition: string,
  runningCounts: Readonly<Record<string, number>>,
) => new AgentCapacityError(refusal('route.named-agent-at-capacity', condition), runningCounts)

export const namedAgentNotEligibleError = (agent: string, jobName: string, why: string) =>
  new RoutingRefusalError(
    refusal(
      'route.named-agent-not-eligible',
      `agent "${agent}" not eligible for ${jobName}: ${why}`,
    ),
  )
