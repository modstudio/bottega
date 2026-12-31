import { type Shard as CheckShard, parseShard } from '../shared/shard.ts'
import { CHECK_LEGS, STATIC_OMIT_GROUPS, STATIC_PARTS } from './check-plan.ts'

// The suite budgets detect runtime regressions. The CI suite CPU budget sits above
// the shard-to-shard variance of shared CI runners, so only a large regression
// fails it. The static budget only reports. The generous hung-suite bound
// separately stops a wedged child from hanging the gate indefinitely.
export const SUITE_RUNTIME_BUDGET_MS = 120_000
export const SUITE_CPU_BUDGET_MS = 300_000
const STATIC_CPU_BUDGET_MS = 180_000
export const HUNG_SUITE_TIMEOUT_MS = 900_000

export function cpuBudgetMs(mode: CheckArguments['mode']): number {
  return mode === 'suite' ? SUITE_CPU_BUDGET_MS : STATIC_CPU_BUDGET_MS
}

export type RuntimeBudgetVerdict = 'within' | 'over-informational' | 'over-fatal'
export type RuntimeMeasure = 'wall' | 'cpu'
export type CommandCpuSample = { name: string; userMs: number; systemMs: number }
export type AttributedCommandCpu = { name: string; cpuMs: number; share: number }
export type DependencyInstallFacts = {
  workerRun: boolean
  nodeModulesPresent: boolean
  lockfileReadable: boolean
  provisioningSourceResolved: boolean
  lockfileMatchesProvisioningSource: boolean
}
export type DependencyInstallDecision =
  | 'normal-install'
  | 'skip-provisioned'
  | 'refuse-lockfile-change'
  | 'refuse-unreadable-lockfile'
  | 'refuse-missing-node-modules'
  | 'refuse-unresolved-provisioning-source'

export type DependencyProvisioningBaseFacts =
  | { borrowedCheckout: true }
  | {
      borrowedCheckout: false
      recordedBase: string | null
    }
export type DependencyProvisioningBase =
  | { kind: 'head' }
  | { kind: 'recorded'; commit: string }
  | { kind: 'unresolved' }

/** Select the commit whose dependencies the worktree recipe provisioned. */
export function dependencyProvisioningBase(
  facts: DependencyProvisioningBaseFacts,
): DependencyProvisioningBase {
  if (facts.borrowedCheckout) return { kind: 'head' }
  if (!facts.recordedBase?.trim()) return { kind: 'unresolved' }
  return { kind: 'recorded', commit: facts.recordedBase }
}

/**
 * Decide whether the gate may use dependencies provisioned before a worker entered its sandbox.
 * The provisioning source is the base commit the run recorded, which is the commit where the
 * worktree recipe installed the dependencies.
 */
export function dependencyInstallDecision(
  facts: DependencyInstallFacts,
): DependencyInstallDecision {
  if (!facts.workerRun) return 'normal-install'
  if (!facts.nodeModulesPresent) return 'refuse-missing-node-modules'
  if (!facts.lockfileReadable) return 'refuse-unreadable-lockfile'
  if (!facts.provisioningSourceResolved) return 'refuse-unresolved-provisioning-source'
  return facts.lockfileMatchesProvisioningSource ? 'skip-provisioned' : 'refuse-lockfile-change'
}

const CHECK_LEG_NAMES = CHECK_LEGS.map((leg) => leg.name)
type CheckLegName = (typeof CHECK_LEGS)[number]['name']
type StaticOmitGroup = keyof typeof STATIC_OMIT_GROUPS
type StaticPart = keyof typeof STATIC_PARTS
const SHARDED_LEGS = CHECK_LEGS.filter((leg) =>
  leg.suite.some((command) => 'shards' in command),
).map((leg) => leg.name)
const STATIC_PART_NAMES = Object.keys(STATIC_PARTS)
type CheckOnly = CheckLegName | 'root'
export type CheckArguments = {
  mode: 'static' | 'suite' | 'worker'
  only?: CheckOnly
  shard?: CheckShard
  part?: StaticPart
  omit: StaticOmitGroup[]
}
type ParsedArgument =
  | { kind: 'suite' }
  | { kind: 'worker' }
  | { kind: 'only'; value: CheckOnly }
  | { kind: 'shard'; value: CheckShard }
  | { kind: 'part'; value: StaticPart }
  | { kind: 'omit'; value: StaticOmitGroup }

function parseShardArgument(argument: string): ParsedArgument {
  const value = argument.slice('--shard='.length)
  try {
    return { kind: 'shard', value: parseShard(value) }
  } catch (error) {
    throw new Error(`invalid --shard=${value}; ${error instanceof Error ? error.message : error}`)
  }
}

function parseArgument(argument: string): ParsedArgument {
  if (argument === '--suite') return { kind: 'suite' }
  if (argument === '--worker') return { kind: 'worker' }
  if (argument.startsWith('--only=')) {
    const value = argument.slice('--only='.length)
    if (value !== 'root' && !CHECK_LEG_NAMES.includes(value as CheckLegName)) {
      throw new Error(
        `invalid --only=${value}; expected one of ${CHECK_LEG_NAMES.join(', ')}, root`,
      )
    }
    return { kind: 'only', value: value as CheckOnly }
  }
  if (argument.startsWith('--shard=')) return parseShardArgument(argument)
  if (argument.startsWith('--part=')) {
    const value = argument.slice('--part='.length)
    if (!STATIC_PART_NAMES.includes(value))
      throw new Error(`invalid --part=${value}; expected one of ${STATIC_PART_NAMES.join(', ')}`)
    return { kind: 'part', value: value as StaticPart }
  }
  if (argument.startsWith('--omit=')) {
    const value = argument.slice('--omit='.length)
    if (!(value in STATIC_OMIT_GROUPS)) {
      throw new Error(
        `invalid --omit=${value}; expected one of ${Object.keys(STATIC_OMIT_GROUPS).join(', ')}`,
      )
    }
    return { kind: 'omit', value: value as StaticOmitGroup }
  }
  throw new Error(`unknown check argument ${JSON.stringify(argument)}`)
}

function singleValue<T>(values: readonly T[], option: string): T | undefined {
  if (values.length > 1) throw new Error(`${option} may be provided only once`)
  return values[0]
}

function validateCheckMode({
  suite,
  worker,
  only,
  shard,
  omit,
  part,
}: Omit<CheckArguments, 'mode'> & { suite: boolean; worker: boolean }): void {
  if (suite && worker) throw new Error('--suite and --worker are mutually exclusive')
  if (!suite && (only || shard)) throw new Error('--only and --shard require --suite')
  if ((suite || worker) && omit.length > 0)
    throw new Error('--omit applies only to the static check')
  if ((suite || worker) && part) throw new Error('--part applies only to the static check')
  if (shard && only && !SHARDED_LEGS.some((name) => name === only)) {
    throw new Error(`--shard with --only applies to these suites: ${SHARDED_LEGS.join(', ')}`)
  }
}

export function parseCheckArguments(argv: readonly string[]): CheckArguments {
  const parsed = argv.map(parseArgument)
  const suite = singleValue(
    parsed.filter((argument) => argument.kind === 'suite'),
    '--suite',
  )
  const worker = singleValue(
    parsed.filter((argument) => argument.kind === 'worker'),
    '--worker',
  )
  const only = singleValue(
    parsed.filter((argument) => argument.kind === 'only').map((argument) => argument.value),
    '--only',
  )
  const shard = singleValue(
    parsed.filter((argument) => argument.kind === 'shard').map((argument) => argument.value),
    '--shard',
  )
  const omit = parsed
    .filter((argument) => argument.kind === 'omit')
    .map((argument) => argument.value)
  const part = singleValue(
    parsed.filter((argument) => argument.kind === 'part').map(({ value }) => value),
    '--part',
  )
  validateCheckMode({ suite: Boolean(suite), worker: Boolean(worker), only, shard, omit, part })
  return {
    mode: suite ? 'suite' : worker ? 'worker' : 'static',
    ...(only ? { only } : {}),
    ...(shard ? { shard } : {}),
    ...(part ? { part } : {}),
    omit,
  }
}

export function selectedCheckLegs(options: CheckArguments): CheckLegName[] {
  if (options.only === 'root') return []
  return options.only ? [options.only] : [...CHECK_LEG_NAMES]
}

export function runsRootSuiteTests(options: CheckArguments): boolean {
  return options.mode === 'suite' && options.only === 'root'
}

export function attributeCommandCpu(commands: CommandCpuSample[]): {
  totalMs: number
  commands: AttributedCommandCpu[]
} {
  const commandCpu = commands.map((command) => ({
    name: command.name,
    cpuMs: command.userMs + command.systemMs,
  }))
  const totalMs = commandCpu.reduce((total, command) => total + command.cpuMs, 0)
  const attributed = commandCpu
    .map((command) => ({
      ...command,
      share: totalMs === 0 ? 0 : command.cpuMs / totalMs,
    }))
    .sort((left, right) => right.cpuMs - left.cpuMs || left.name.localeCompare(right.name))
  return { totalMs, commands: attributed }
}

export function decideRuntimeBudget({
  elapsedMs,
  budgetMs,
  ci,
  measure,
}: {
  elapsedMs: number
  budgetMs: number
  ci: boolean
  measure: RuntimeMeasure
}): RuntimeBudgetVerdict {
  if (elapsedMs <= budgetMs) return 'within'
  return ci && measure === 'cpu' ? 'over-fatal' : 'over-informational'
}

type SuiteCommand = {
  argv: readonly string[]
  unitTests: boolean
  shards?: true
  shardsWithoutOnly?: true
}

export function suiteCommandsForShard(
  commands: readonly SuiteCommand[],
  options: Pick<CheckArguments, 'only' | 'shard'>,
): SuiteCommand[] {
  const { shard, only } = options
  if (!shard) return [...commands]
  return commands.flatMap((command) => {
    if (command.shards && (only || command.shardsWithoutOnly))
      return [{ ...command, argv: [...command.argv, `--shard=${shard.value}`] }]
    return !only || shard.index === 1 ? [command] : []
  })
}
