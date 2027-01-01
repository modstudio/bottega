// concern: run-options
/** Declares the caller-owned inputs to one run lifecycle. */
import type { Pack } from '../canon/canon.ts'
import type { ReviewLensInputStatuses } from '../database/review-lens-input-artifact.ts'
import type { ProbeContextLimit } from '../dispatch/probe-launch-overrides.ts'
import type { VerifiedTreeDestination } from '../lifecycle/tree-creation-admission.ts'
import type { McpRequest } from '../mcp/mcp-preflight.ts'
import type { ReviewRole } from '../review/review-role.ts'
import type { ResolvedReviewTarget } from '../review/review-target.ts'
import type { ResolvedTaskBranch } from '../route/failover.ts'
import type { RoutedSelection } from '../route/route.ts'
import type { TransportName } from '../transport/transport.ts'
import type { RunResumeOptions } from './run-resume-options.ts'

export type RunOptions = {
  binding?: { cursorRecordId: string; stepSlug: string }
  specFromWorkflowStep?: boolean
  job: string
  prompt: string
  agent?: string
  agentExplicit?: boolean
  routedAgent?: RoutedSelection
  dispatchMcpPreflightedAgent?: string
  canonEvaluation?: true
  verifiedTreeDestination?: VerifiedTreeDestination
  schemaPath?: string
  mcp?: McpRequest
  probe?: boolean
  probeContextLimit?: ProbeContextLimit
  probeReaderSuites?: boolean
  label?: string
  lens?: string
  lensInputs?: ReviewLensInputStatuses
  reviewRole?: ReviewRole
  model?: string
  transport?: TransportName
  cwd?: string
  canonPack?: Pack
  launchCwd?: string
  repo?: string
  projectRecordId?: string
  retryOf?: string
  noFailover?: boolean
  noWaitCapacity?: boolean
  ownerSession?: string | null
  automaticFailover?: boolean
  seed?: string
  key?: string
  base?: string
  launchBase?: string
  continueBranch?: string
  resolvedTaskBranch?: ResolvedTaskBranch | null
  avoid?: string[]
  distinctModels?: string[]
  carry?: boolean
  review?: string
  reserveId?: string
  resume?: RunResumeOptions
  deliverables?: string[]
  timeoutMinutes?: number
  resolvedReviewTarget?: ResolvedReviewTarget
}
