export type CallBudgetName =
  | 'git-plumbing'
  | 'git-probe'
  | 'git-object'
  | 'git-network'
  | 'git-ref-move'
  | 'process-table'
  | 'service-lifecycle'
  | 'self-cli'
  | 'release-build'
  | 'machine-update'
  | 'hosted-api'
  | 'hosted-close-out'
  | 'hetzner-api'
  | 'release-download'
  | 'release-publish'
  | 'agent-cli'
  | 'curator-run'
  | 'sandbox-probe'
  | 'setup-command'
  | 'docker-probe'
  | 'keychain'
  | 'docker'
  | 'gh'

export type CallBudget = {
  deadlineMs: number
  totalMs?: number
  outputBytes: number
  /** Applies to startBounded; startBoundedSync kills the process group at the deadline. */
  graceMs: number
}

const MIB = 1024 * 1024
// Claude command logs, measured 2026-11-07, showed a 155.033s maximum update; round upward.
export const MACHINE_UPDATE_LOCK_WAIT_MS = 3 * 60_000
export const MACHINE_UPDATE_HUB_READ_BUSY_TIMEOUT_MS = 15_000

export const CALL_BUDGETS: Readonly<Record<CallBudgetName, CallBudget>> = Object.freeze({
  'git-plumbing': { deadlineMs: 30_000, outputBytes: 16 * MIB, graceMs: 2_000 },
  'git-probe': { deadlineMs: 3_000, outputBytes: 16 * MIB, graceMs: 1_000 },
  /** Whole-object reads (binary patches, blobs) whose size follows the project's content. */
  'git-object': { deadlineMs: 120_000, outputBytes: 512 * MIB, graceMs: 2_000 },
  'git-network': { deadlineMs: 120_000, outputBytes: 16 * MIB, graceMs: 5_000 },
  // Covers repository hooks, such as post-merge, that git runs inside a ref move.
  'git-ref-move': { deadlineMs: 180_000, outputBytes: 16 * MIB, graceMs: 5_000 },
  // Allow systemd's default 90-second stop timeout to complete.
  'service-lifecycle': { deadlineMs: 120_000, outputBytes: 4 * MIB, graceMs: 1_000 },
  'process-table': { deadlineMs: 10_000, outputBytes: 4 * MIB, graceMs: 1_000 },
  'self-cli': { deadlineMs: 60_000, outputBytes: 16 * MIB, graceMs: 5_000 },
  // Measured with `bun run orch -- release check v0.5.12`: 5.38s on Bun 1.4.4;
  // allow a cold CI runner ten minutes for the Vite and compiled-binary build.
  'release-build': { deadlineMs: 600_000, outputBytes: 16 * MIB, graceMs: 5_000 },
  /** Must cover MIGRATION_DRAIN_TIMEOUT_MS, MIGRATION_WINDOW_WAIT_MS, MACHINE_UPDATE_LOCK_WAIT_MS, and the release-download total, which the child may spend in sequence. */
  'machine-update': {
    deadlineMs: 1_200_000 + MACHINE_UPDATE_LOCK_WAIT_MS,
    outputBytes: 16 * MIB,
    graceMs: 5_000,
  },
  'hosted-api': {
    deadlineMs: 30_000,
    totalMs: 60_000,
    outputBytes: 16 * MIB,
    graceMs: 0,
  },
  'hosted-close-out': {
    deadlineMs: 2_000,
    totalMs: 2_000,
    outputBytes: 16 * MIB,
    graceMs: 0,
  },
  'hetzner-api': {
    deadlineMs: 30_000,
    totalMs: 30_000,
    outputBytes: 4 * MIB,
    graceMs: 0,
  },
  'release-download': {
    deadlineMs: 300_000,
    totalMs: 300_000,
    outputBytes: 512 * MIB,
    graceMs: 0,
  },
  'release-publish': { deadlineMs: 1_800_000, outputBytes: 16 * MIB, graceMs: 5_000 },
  'agent-cli': { deadlineMs: 60_000, outputBytes: 16 * MIB, graceMs: 5_000 },
  'curator-run': { deadlineMs: 31 * 60_000, outputBytes: 16 * MIB, graceMs: 5_000 },
  'sandbox-probe': { deadlineMs: 3_000, outputBytes: 1 * MIB, graceMs: 1_000 },
  'setup-command': { deadlineMs: 5_000, outputBytes: 4 * MIB, graceMs: 1_000 },
  'docker-probe': { deadlineMs: 10_000, outputBytes: 1 * MIB, graceMs: 1_000 },
  keychain: { deadlineMs: 120_000, outputBytes: 16 * MIB, graceMs: 5_000 },
  docker: { deadlineMs: 120_000, outputBytes: 16 * MIB, graceMs: 5_000 },
  gh: { deadlineMs: 60_000, outputBytes: 16 * MIB, graceMs: 5_000 },
})

function budgetForGitSubcommand(subcommand: string): CallBudgetName {
  if (['pull', 'merge', 'rebase', 'checkout', 'switch'].includes(subcommand)) return 'git-ref-move'
  return ['fetch', 'ls-remote', 'push', 'clone'].includes(subcommand)
    ? 'git-network'
    : 'git-plumbing'
}

/** Select the shared process budget from a gh or git argv. */
export function budgetForArgv(argv: readonly string[]): CallBudgetName {
  if (argv[0] === 'gh') return 'gh'
  if (argv[0] !== 'git') return 'git-plumbing'

  const gitGlobalOptionsWithSeparateValues = new Set([
    '-C',
    '-c',
    '--git-dir',
    '--work-tree',
    '--namespace',
    '--config-env',
  ])
  let skipValue = false
  for (const argument of argv.slice(1)) {
    if (skipValue) {
      skipValue = false
      continue
    }
    if (gitGlobalOptionsWithSeparateValues.has(argument)) {
      skipValue = true
      continue
    }
    if (argument.startsWith('-')) continue
    return budgetForGitSubcommand(argument)
  }
  return 'git-plumbing'
}

export type CallBound = 'deadline' | 'output'

export class BoundExceededError extends Error {
  readonly command: string
  readonly budget: CallBudgetName
  readonly bound: CallBound
  readonly value: number

  constructor(command: string, budget: CallBudgetName, bound: CallBound, value: number) {
    const unit = bound === 'deadline' ? 'ms' : 'bytes'
    const total = bound === 'deadline' ? CALL_BUDGETS[budget].totalMs : undefined
    const totalDescription = total === undefined ? '' : ` per attempt (${total} ms total)`
    super(
      `${command} exceeded its ${budget} ${bound} bound of ${value} ${unit}${totalDescription}; declare a larger named budget in shared/call-budgets.ts if the call legitimately needs more`,
    )
    this.name = 'BoundExceededError'
    this.command = command
    this.budget = budget
    this.bound = bound
    this.value = value
  }
}
