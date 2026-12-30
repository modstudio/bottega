// concern: agent-commands
/** Owns agent registry mutations and catalogue presentation. Must not know CLI grammar. */

import { PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import { requestedSpace } from '../../../shared/command-space.ts'
import { flagValue } from '../cli/args.ts'
import { db } from '../database/db.ts'
import { explicitCommandSpace } from '../record/record-command-space.ts'
import { requireHostedRecord } from '../record/record-write-authority.ts'
import { probeAgent, recordSuccessfulRegistrationProbe } from './agent-probe.ts'
import {
  AGENTS,
  type AgentMutation,
  addAgent,
  agentRows,
  type Backend,
  type Harness,
  type RegistrationProbeResult,
  removeAgent,
} from './agent-registry.ts'
import { setAgentWithCapacityGuard } from './agent-set-capacity.ts'
import { listSharedAgents, shareAgent, shareAllAgents, unshareAgent } from './agent-share.ts'
import type { RequestSettings } from './goose-provider.ts'
import {
  available,
  ensureLocalHealth,
  harnessInstalled,
  modelHostModel,
  unavailableReason,
} from './model-host.ts'

type Presentation = { log(value: string): void; setExitCode(code: number): void }
type AgentCommandVerb = 'add' | 'set' | 'remove' | 'probe' | 'show' | 'share' | 'unshare'
type AgentCommandHandler = (
  name: string,
  argv: string[],
  presentation: Presentation,
  dependencies: AgentCommandDependencies,
) => void | Promise<void>
type AgentCommandDependencies = { probeAgent: typeof probeAgent }

const agentCommandDependencies: AgentCommandDependencies = { probeAgent }

const AGENT_COMMAND_HANDLERS: Record<AgentCommandVerb, AgentCommandHandler> = {
  add: addCommand,
  set: setCommand,
  remove: (name, _argv, presentation) => {
    removeAgent(name)
    presentation.log(`removed ${name}`)
  },
  probe: (name, argv, presentation, dependencies) =>
    probeCommand(name, argv, presentation, dependencies),
  show: (name, _argv, presentation) => showCommand(name, presentation),
  share: async (name, argv, presentation) => {
    const space = requiredSpace('share')
    if (argv.includes('--all')) {
      if (name) throw new Error('--all cannot be used with an agent name')
      const results = await shareAllAgents(await selectedAgentSpace(space, 'share'))
      for (const result of results) {
        presentation.log(
          result.skipped
            ? `skipped: ${result.name} (${result.skipped})`
            : result.error
              ? `${result.name}: failed — ${result.error}`
              : `${result.name}: shared with ${space}`,
        )
      }
      if (results.some((result) => result.error)) presentation.setExitCode(1)
      return
    }
    if (!name) throw new Error(`an agent name is required unless --all is used`)
    presentation.log(
      JSON.stringify(await shareAgent(name, await selectedAgentSpace(space, 'share'))),
    )
  },
  unshare: async (name, _argv, presentation) => {
    const space = requiredSpace('unshare')
    await unshareAgent(name, await selectedAgentSpace(space, 'unshare'), undefined, space)
    presentation.log(`unshared ${name} from ${space}`)
  },
}

async function selectedAgentSpace(space: string, verb: 'share' | 'unshare' | 'list') {
  requireHostedRecord(`${PLATFORM_SLUG} agent ${verb}`)
  return (await explicitCommandSpace(null, space))!.spaceId
}

function requiredSpace(verb: 'share' | 'unshare'): string {
  const space = requestedSpace()
  if (!space)
    throw new Error(
      `error: required option '--space <space>' not specified\nusage: ${PLATFORM_SLUG} agent ${verb} <name> --space <space>`,
    )
  return space
}

function setCommand(name: string, argv: string[], presentation: Presentation): void {
  const input = mutation(argv)
  const result = setAgentWithCapacityGuard(name, input)
  presentation.log(JSON.stringify(result.row))
  if (result.capacityLossJobs.length) {
    presentation.log(`capacity loss allowed for jobs: ${result.capacityLossJobs.join(', ')}`)
  }
}

export const AGENT_COMMAND_VERBS = Object.keys(AGENT_COMMAND_HANDLERS) as AgentCommandVerb[]

function isAgentCommandVerb(value: string | undefined): value is AgentCommandVerb {
  return AGENT_COMMAND_VERBS.some((verb) => verb === value)
}

const parseJobs = (value: string | undefined) =>
  value === undefined
    ? undefined
    : value === 'any'
      ? null
      : value.split(',').map((entry) => entry.trim())

function assertApiKeyFlags(argv: string[], value: string | undefined): void {
  if (value !== undefined && argv.includes('--clear-api-key-secret'))
    throw new Error('--api-key-secret and --clear-api-key-secret are mutually exclusive')
}

function assertProviderFlags(argv: string[], value: string | undefined): void {
  if (value !== undefined && argv.includes('--clear-provider'))
    throw new Error('--provider and --clear-provider are mutually exclusive')
}

function providerMutation(
  argv: string[],
  value: string | undefined,
): Pick<AgentMutation, 'provider'> {
  assertProviderFlags(argv, value)
  if (argv.includes('--clear-provider')) return { provider: null }
  return value ? { provider: value } : {}
}

const RESERVED_REQUEST_SETTING_KEYS = new Set([
  'model',
  'messages',
  'tools',
  'stream',
  'stream_options',
  'max_tokens',
  'max_completion_tokens',
])

function parseRequestSettings(value: string): RequestSettings {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new Error('--request-settings must be a JSON object')
  }
  if (parsed === null || Array.isArray(parsed) || typeof parsed !== 'object') {
    throw new Error('--request-settings must be a JSON object')
  }
  const reserved = Object.keys(parsed).find((key) => RESERVED_REQUEST_SETTING_KEYS.has(key))
  if (reserved) {
    throw new Error(
      `--request-settings may not set reserved key ${JSON.stringify(reserved)}; ${PLATFORM_NAME} sets it on every Goose request, so remove it`,
    )
  }
  return parsed as RequestSettings
}

function requestSettingsMutation(
  argv: string[],
  value: string | undefined,
): Pick<AgentMutation, 'requestSettings'> {
  if (value !== undefined && argv.includes('--clear-request-settings')) {
    throw new Error('--request-settings and --clear-request-settings are mutually exclusive')
  }
  if (argv.includes('--clear-request-settings')) return { requestSettings: null }
  return value === undefined ? {} : { requestSettings: parseRequestSettings(value) }
}

function booleanFlag(name: string, value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined
  if (value !== 'true' && value !== 'false') throw new Error(`--${name} must be true or false`)
  return value === 'true'
}

function routingSwitches(
  flag: (name: string) => string | undefined,
): Pick<AgentMutation, 'routeMetered' | 'trainsOnInputs' | 'secondOnly'> {
  const routeMetered = booleanFlag('route-metered', flag('route-metered'))
  const trainsOnInputs = booleanFlag('trains-on-inputs', flag('trains-on-inputs'))
  const secondOnly = booleanFlag('second-only', flag('second-only'))
  return {
    ...(routeMetered !== undefined ? { routeMetered } : {}),
    ...(trainsOnInputs !== undefined ? { trainsOnInputs } : {}),
    ...(secondOnly !== undefined ? { secondOnly } : {}),
  }
}

function mutation(argv: string[]): AgentMutation {
  const flag = (name: string) => flagValue(argv, name)
  const apiKeySecret = flag('api-key-secret')
  assertApiKeyFlags(argv, apiKeySecret)
  const provider = flag('provider')
  const requestSettings = flag('request-settings')
  const enabled = booleanFlag('enabled', flag('enabled'))
  const billing = flag('billing')
  const context = flag('context-tokens'),
    jobs = flag('jobs'),
    prefer = flag('prefer'),
    maxConcurrent = flag('max-concurrent')
  return {
    ...(flag('harness') ? { harness: flag('harness') as Harness } : {}),
    ...(flag('backend') ? { backend: flag('backend') as Backend } : {}),
    ...(flag('model') ? { model: flag('model')! } : {}),
    ...(flag('base-url') ? { baseUrl: flag('base-url')! } : {}),
    ...(apiKeySecret ? { apiKeySecret } : {}),
    ...(argv.includes('--clear-api-key-secret') ? { apiKeySecret: null } : {}),
    ...providerMutation(argv, provider),
    ...requestSettingsMutation(argv, requestSettings),
    ...(billing ? { billing: billing as AgentMutation['billing'] } : {}),
    ...routingSwitches(flag),
    ...(context ? { contextTokens: Number(context) } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(flag('reason') !== undefined ? { reason: flag('reason')! } : {}),
    ...(jobs !== undefined ? { jobs: parseJobs(jobs) } : {}),
    ...(prefer !== undefined ? { preferredJobs: parseJobs(prefer) ?? [] } : {}),
    ...(maxConcurrent !== undefined ? { maxConcurrent: Number(maxConcurrent) } : {}),
  }
}

export async function agentCommand(
  argv: string[],
  presentation: Presentation,
  dependencies: AgentCommandDependencies = agentCommandDependencies,
): Promise<void> {
  const sub = argv[1],
    name = argv[2]?.startsWith('--') ? undefined : argv[2]
  if (!isAgentCommandVerb(sub)) {
    throw new Error(
      `unknown agent command "${sub ?? ''}"; valid commands: ${AGENT_COMMAND_VERBS.join(', ')}`,
    )
  }
  if (!name && !(sub === 'share' && argv.includes('--all')))
    throw new Error(
      `an agent name is required\nusage: ${PLATFORM_SLUG} agent ${sub} <name> [options]`,
    )
  await AGENT_COMMAND_HANDLERS[sub](name ?? '', argv, presentation, dependencies)
}

function addCommand(name: string, argv: string[], presentation: Presentation): void {
  const input = mutation(argv)
  if (!input.model) {
    const configured = modelHostModel().trim()
    if (!configured)
      throw new Error(
        'agent add requires --model or BOTTEGA_MODEL_HOST_MODEL\ncleared by: pass --model or set BOTTEGA_MODEL_HOST_MODEL',
      )
    input.model = configured
  }
  presentation.log(JSON.stringify(addAgent(name, input)))
}

async function probeCommand(
  name: string,
  argv: string[],
  presentation: Presentation,
  dependencies: AgentCommandDependencies,
): Promise<void> {
  const result = await dependencies.probeAgent(name, {
    path: process.env.PATH,
    environment: process.env,
    fresh: argv.includes('--fresh'),
    cwd: process.cwd(),
  })
  if (result.ok && !result.billingHold) recordSuccessfulRegistrationProbe(name)
  presentation.log(JSON.stringify(result, null, 2))
  if (result.refusal) presentation.log(result.refusal)
  if (!result.ok || result.billingHold) presentation.setExitCode(1)
}

function showCommand(name: string, presentation: Presentation): void {
  const row = agentRows().find((candidate) => candidate.name === name)
  if (!row) throw new Error(`unknown agent "${name}"`)
  const judged = db()
    .query(
      'SELECT job, COUNT(*) AS count FROM run r JOIN score s ON s.run_record_id=r.record_id WHERE r.agent=? GROUP BY job ORDER BY job',
    )
    .all(name) as { job: string; count: number }[]
  presentation.log(
    JSON.stringify(
      {
        ...row,
        request_settings: row.request_settings ? JSON.parse(row.request_settings) : null,
        caps: JSON.parse(row.caps),
        probeResult: row.probe_result ? JSON.parse(row.probe_result) : null,
        judged,
      },
      null,
      2,
    ),
  )
}

export function agentReadinessPresentation(facts: {
  name: string
  enabled: boolean
  disabledReason: string | null | undefined
  executableFound: boolean
  probedAt: string | null | undefined
  available: boolean
  unavailableReason: string | null
  probeBudgetKind?: NonNullable<RegistrationProbeResult['budget']>['kind']
}): string {
  if (!facts.enabled) return `disabled — ${facts.disabledReason}`
  if (!facts.executableFound) return 'not installed'
  if (!facts.probedAt)
    return `installed but not probed — ${PLATFORM_SLUG} agent probe ${facts.name}`
  if (!facts.available) return `unavailable — ${facts.unavailableReason}`
  if (facts.probeBudgetKind === 'unknown') return 'OpenRouter key budget not verified'
  return 'ready'
}

async function spaceAgentsCommand(
  space: string,
  json: boolean,
  presentation: Presentation,
): Promise<void> {
  const declarations = await listSharedAgents(await selectedAgentSpace(space, 'list'))
  for (const line of spaceAgentPresentation(space, declarations, json)) presentation.log(line)
}

export function spaceAgentPresentation(
  space: string,
  declarations: Awaited<ReturnType<typeof listSharedAgents>>,
  json: boolean,
): string[] {
  if (json) return [JSON.stringify(declarations)]
  if (!declarations.length) return [`space ${space} has no agent declarations`]
  return declarations.map((declaration) => {
    const state = declaration.enabled ? 'enabled' : `disabled — ${declaration.disabledReason}`
    const secondOnly = declaration.secondOnly ? ' second-only' : ''
    return `${declaration.name} harness=${declaration.harness} model=${declaration.model} ${state}${secondOnly}`
  })
}

export async function agentsCommand(
  json: boolean,
  presentation: Presentation,
  space?: string,
): Promise<void> {
  if (space) return spaceAgentsCommand(space, json, presentation)
  const payload = await agentsPayload()
  if (json) {
    presentation.log(JSON.stringify(payload))
    return
  }
  const rows = Object.values(AGENTS).map((agent) => ({
    agent,
    readiness: agentReadinessPresentation({
      name: agent.name,
      enabled: agent.enabled !== false,
      disabledReason: agent.disabledReason,
      executableFound: harnessInstalled(agent.name),
      probedAt: agent.probedAt,
      available: available(agent.name),
      unavailableReason: unavailableReason(agent.name),
      probeBudgetKind: (agent.probeResult as RegistrationProbeResult | null)?.budget?.kind,
    }),
  }))
  for (const { agent, readiness } of rows)
    presentation.log(
      `${agent.name.padEnd(7)} ${readiness} ${agent.billing.padEnd(13)} repo=${agent.caps.readsRepo ? 'y' : 'n'} mcp=${agent.caps.mcp ? 'y' : 'n'} schema=${agent.caps.schema ? 'y' : 'n'}${agent.secondOnly ? ' second-only' : ''}  ${agent.notes}`,
    )
  presentation.log(
    `\nready: ${
      rows
        .filter((row) => row.readiness === 'ready')
        .map((row) => row.agent.name)
        .join(', ') || 'none'
    }`,
  )
}

export async function agentsPayload() {
  await ensureLocalHealth()
  return Object.values(AGENTS).map((agent) => {
    const caps = { ...agent.caps } as Record<string, boolean | number | null>
    delete caps.contextTokens
    return {
      name: agent.name,
      caps,
      model: agent.model,
      operatedBy: agent.operatedBy,
      secondOnly: Boolean(agent.secondOnly),
      contextTokens: Number.isFinite(agent.contextTokens) ? agent.contextTokens : null,
      maxPromptBytes: Number.isFinite(agent.maxPromptBytes) ? agent.maxPromptBytes : null,
      timeoutMs: agent.timeoutMs,
    }
  })
}
