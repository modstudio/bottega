import { INSTALL_GUIDE_URL, PLATFORM_SLUG } from '../shared/brand.ts'
import { withRequestedSpace } from '../shared/command-space.ts'
import type { PublicCommandInvocation } from '../shared/commander-public-path.ts'
import { BOTTEGA_ENTRY_PROTOCOL } from '../shared/self-spawn.ts'
import {
  joinStorageMeasurements,
  type TableLifecycle,
  type TableStorageMeasurement,
  type TableStorageReport,
} from '../shared/storage-lifecycle.ts'
import { reportLegacyCalls } from './legacy-calls.ts'
import { type LeadingOverrideFlags, splitLeadingOverrideFlags } from './override-flags.ts'
import { type CommandRoute, GROUPS, HAND_PARSED_OWNERS, ROUTES, resolveRoute } from './routes.ts'
import { parseSpaceFlags } from './space-flags.ts'
import { formatCompositeStorageReport } from './storage-report.ts'

export type BinaryEntries = {
  workerRecordRead?(argv: string[], requested?: string): Promise<number | null>
  orch(argv: string[], invocation?: PublicCommandInvocation): Promise<number>
  hub(argv: string[], invocation?: PublicCommandInvocation): Promise<number>
  orchOutbox(input: { limit: number; after: number }): Promise<Record<string, unknown>[]>
  hubOutbox(input: { limit: number; after: string | null }): Promise<Record<string, unknown>[]>
  hubOutboxSummaryLines(rows: readonly Record<string, unknown>[]): Promise<string[]>
  orchStorage?(): Promise<{
    declarations: readonly TableLifecycle[]
    measurements: TableStorageMeasurement[]
    missing: TableStorageReport['missing']
    resources?: unknown
    resourcesText?: string
    resourceError?: string
  }>
  hubStorage?(): Promise<{
    declarations: readonly TableLifecycle[]
    measurements: TableStorageMeasurement[]
  }>
  /** Validates and installs the leading override flags for this invocation; throws a refusal. */
  applyOverrideFlags(flags: LeadingOverrideFlags): Promise<void>
  runExec(argv: string[]): Promise<number>
  askProxy(argv: string[]): Promise<number>
  retrievalSearch(argv: string[]): Promise<void>
  checkAttribution(argv: string[]): Promise<number>
  schemaCheck(argv: string[]): Promise<number>
  rungRunner(argv: string[]): Promise<number>
  keylessCursorIdleAdmission(
    action: 'task new',
  ): Promise<
    | { kind: 'allow' }
    | { kind: 'refuse'; message: string }
    | { kind: 'failed'; reason: string; remedy: string }
  >
}

type OutboxOwner = 'orch' | 'hub'
type ParsedOutboxId = { owner: OutboxOwner; id: string }

function parseOutboxQualifiedId(value: string): ParsedOutboxId | { refusal: string } {
  const match = value.match(/^(orch|hub):(.+)$/)
  if (!match)
    return {
      refusal: `outbox entry ids must include their owner; run \`${PLATFORM_SLUG} record outbox\` to list them`,
    }
  const owner = match[1] as OutboxOwner
  const id = match[2]!
  if (owner === 'orch' && !/^\d+$/.test(id))
    return {
      refusal: `orchestrator outbox ids are decimal row numbers; run \`${PLATFORM_SLUG} record outbox\``,
    }
  return { owner, id }
}

const ORCHESTRATOR_OUTBOX_PATH = ['record', 'outbox'] as const

function helpRequested(rest: readonly string[]): boolean {
  return rest[0] === 'help' || rest.some((argument) => argument === '--help' || argument === '-h')
}

export function routeHelp(route: CommandRoute): string {
  const required = route.requiredOptions ?? []
  const requiredFlags = new Set(required.map((option) => option.split(' ')[0]))
  const hasOptionalCompositeOptions = route.composite?.some((part) =>
    Object.keys(part.options ?? {}).some((flag) => !requiredFlags.has(flag)),
  )
  const suffix = [
    ...(route.positionals ?? []).map((name) => `<${name}>`),
    ...required,
    ...(hasOptionalCompositeOptions || !route.composite?.length ? ['[options]'] : []),
  ].join(' ')
  const lines = [`usage: ${PLATFORM_SLUG} ${route.command.join(' ')} ${suffix}`]
  if (route.description) lines.push('', route.description)
  if (route.options?.length) {
    const width = Math.max(...route.options.map((option) => option.flags.length))
    lines.push('', 'Options:')
    for (const option of route.options) {
      lines.push(`  ${option.flags.padEnd(width)}  ${option.description}`)
    }
  }
  if (route.composite?.length) {
    lines.push('', 'Parts:')
    for (const part of route.composite) {
      const optionNames = Object.entries(part.options ?? {}).map(([flag, takesValue]) =>
        takesValue ? `${flag} <value>` : flag,
      )
      lines.push(`  ${part.label}${optionNames.length ? `: ${optionNames.join(', ')}` : ''}`)
    }
  }
  return lines.join('\n')
}

function qualifiedOutboxRows(
  owner: OutboxOwner,
  rows: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
  return rows.map((row) => ({ ...row, id: `${owner}:${String(row.id)}`, owner }))
}

function outboxListOptions(
  rest: string[],
): { limit: number; after: ParsedOutboxId | null; jsonOutput: boolean } | null {
  let limit = 50
  let after: string | null = null
  let jsonOutput = false
  for (let index = 0; index < rest.length; index++) {
    const argument = rest[index]!
    if (argument === '--json') jsonOutput = true
    else if (argument === '--limit') {
      const value = rest[++index]
      if (!value || !/^\d+$/.test(value)) {
        console.error(
          `--limit requires an integer; run \`${PLATFORM_SLUG} record outbox --limit 50\``,
        )
        return null
      }
      limit = Number(value)
    } else if (argument === '--after') {
      after = rest[++index] ?? null
      if (!after) {
        console.error(
          `--after requires an owner-qualified id; run \`${PLATFORM_SLUG} record outbox\``,
        )
        return null
      }
    } else {
      console.error(
        `unknown record outbox option ${argument}; run \`${PLATFORM_SLUG} record outbox --help\``,
      )
      return null
    }
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    console.error(
      `--limit must be an integer from 1 through 500; run \`${PLATFORM_SLUG} record outbox --limit 500\``,
    )
    return null
  }
  let parsedAfter: ParsedOutboxId | null = null
  if (after) {
    const parsed = parseOutboxQualifiedId(after)
    if ('refusal' in parsed) {
      console.error(parsed.refusal)
      return null
    }
    parsedAfter = parsed
  }
  return { limit, after: parsedAfter, jsonOutput }
}

async function dispatchOutboxList(rest: string[], entries: BinaryEntries): Promise<number> {
  const options = outboxListOptions(rest)
  if (!options) return 2
  const { limit, after, jsonOutput } = options
  const fetchLimit = limit + 1
  const orchRows =
    after?.owner === 'hub'
      ? []
      : await entries.orchOutbox({
          limit: fetchLimit,
          after: after?.owner === 'orch' ? Number(after.id) : 0,
        })
  const hubRows = await entries.hubOutbox({
    limit: fetchLimit,
    after: after?.owner === 'hub' ? after.id : null,
  })
  const candidates = [
    ...qualifiedOutboxRows('orch', orchRows),
    ...qualifiedOutboxRows('hub', hubRows),
  ]
  const rows = candidates.slice(0, limit)
  const next =
    candidates.length > limit && rows.length
      ? `${PLATFORM_SLUG} record outbox --after ${String(rows.at(-1)!.id)}`
      : null
  if (jsonOutput) console.log(JSON.stringify({ entries: rows, next }))
  else if (!rows.length) console.log('record outbox is empty')
  else {
    for (const line of await entries.hubOutboxSummaryLines(hubRows)) console.log(line)
    for (const { id, owner, ...row } of rows) {
      console.log(`${String(id)} ${JSON.stringify({ owner, ...row })}`)
      if (typeof row.remedy === 'string')
        console.log(
          `remedy: ${row.remedy}, then ${PLATFORM_SLUG} record outbox discard ${String(id)}`,
        )
    }
    if (next) console.log(`next: ${next}`)
  }
  return 0
}

async function dispatchOutbox(
  rest: string[],
  entries: BinaryEntries,
  invocation: PublicCommandInvocation,
): Promise<number> {
  if (rest.length === 0 || rest[0]?.startsWith('--')) return dispatchOutboxList(rest, entries)
  const [verb, qualifiedId, ...extraArguments] = rest
  // The bulk retry selects orchestrator rows by quarantine reason, so it names no row id.
  if (verb === 'retry' && qualifiedId?.startsWith('--matching')) {
    return dispatchOrchestratorOutbox(rest, entries, invocation.publicPath)
  }
  if (verb === 'restore-questions') {
    return dispatchOrchestratorOutbox(rest, entries, invocation.publicPath)
  }
  const parsed = parseOutboxQualifiedId(qualifiedId ?? '')
  if ('refusal' in parsed) {
    console.error(parsed.refusal)
    return 2
  }
  const { owner, id } = parsed
  // Each owner's own command validates the verb, so its verb list has one definition.
  const prefix = owner === 'orch' ? [...ORCHESTRATOR_OUTBOX_PATH] : ['outbox']
  return entries[owner](
    [...prefix, verb!, id, ...extraArguments],
    invocationFor(prefix, invocation.publicPath),
  )
}

async function dispatchStorage(rest: string[], entries: BinaryEntries): Promise<number> {
  if (rest.some((argument) => argument !== '--json')) {
    console.error(`usage: ${PLATFORM_SLUG} machine storage [--json]`)
    return 2
  }
  if (!entries.orchStorage || !entries.hubStorage) throw new Error('storage owners are unavailable')
  const [orchestratorResult, hubResult] = await Promise.allSettled([
    entries.orchStorage(),
    entries.hubStorage(),
  ])
  const declarations: TableLifecycle[] = []
  const measurements: TableStorageMeasurement[] = []
  const missing: TableStorageReport['missing'] = []
  let resources: unknown = null
  let resourcesText: string | undefined
  let resourceError: string | undefined
  const reason = (value: unknown) => (value instanceof Error ? value.message : String(value))
  if (orchestratorResult.status === 'fulfilled') {
    const orchestrator = orchestratorResult.value
    declarations.push(...orchestrator.declarations)
    measurements.push(...orchestrator.measurements)
    missing.push(...orchestrator.missing)
    resources = orchestrator.resources ?? null
    resourcesText = orchestrator.resourcesText
    resourceError = orchestrator.resourceError
  } else {
    missing.push({ store: 'orchestrator', reason: reason(orchestratorResult.reason) })
  }
  if (hubResult.status === 'fulfilled') {
    declarations.push(...hubResult.value.declarations)
    measurements.push(...hubResult.value.measurements)
  } else {
    missing.push({ store: 'hub', reason: reason(hubResult.reason) })
  }
  const report = joinStorageMeasurements(declarations, measurements, missing)
  console.log(
    rest.includes('--json')
      ? JSON.stringify({ resources, ...(resourceError ? { resourceError } : {}), ...report })
      : [
          resourcesText,
          resourceError ? `resources missing: ${resourceError}` : undefined,
          formatCompositeStorageReport(report),
        ]
          .filter(Boolean)
          .join('\n'),
  )
  return measurements.length || resources !== null ? 0 : 1
}

function dispatchOrchestratorOutbox(
  rest: readonly string[],
  entries: BinaryEntries,
  publicPath: readonly string[],
): Promise<number> {
  return entries.orch(
    [...ORCHESTRATOR_OUTBOX_PATH, ...rest],
    invocationFor(ORCHESTRATOR_OUTBOX_PATH, publicPath),
  )
}

async function outboxHelp(route: CommandRoute, entries: BinaryEntries): Promise<number> {
  console.log(routeHelp(route))
  console.log('\nOwner commands:')
  const orchestratorResult = await entries.orch(
    [...ORCHESTRATOR_OUTBOX_PATH, '--help'],
    invocationFor(ORCHESTRATOR_OUTBOX_PATH, route.command),
  )
  const hubPath = ['outbox'] as const
  const hubResult = await entries.hub([...hubPath, '--help'], invocationFor(hubPath, route.command))
  return orchestratorResult || hubResult
}

function invocationFor(
  ownerPath: readonly string[],
  publicPath: readonly string[],
): PublicCommandInvocation {
  return { ownerPath, publicPath }
}

function topHelp(): void {
  const machineSetup = ROUTES.find((route) => route.command.join(' ') === 'machine setup')
  if (!machineSetup?.description) throw new Error('machine setup route must have a description')
  console.log(`usage: ${PLATFORM_SLUG} <group> [command] [arguments]\n`)
  console.log('Groups:')
  for (const [name, description] of GROUPS) console.log(`  ${name.padEnd(12)} ${description}`)
  console.log(`\nStart here:
  ${PLATFORM_SLUG} machine setup  ${machineSetup.description}
  ${INSTALL_GUIDE_URL}  install guide`)
}

async function groupHelp(group: string, entries: BinaryEntries): Promise<number> {
  const commands = new Map<string, string>()
  for (const route of ROUTES) {
    if (route.hidden || route.command[0] !== group || route.command.length < 2) continue
    commands.set(route.command[1]!, route.description ?? '')
  }
  console.log(`usage: ${PLATFORM_SLUG} ${group} <command> [arguments]\n`)
  console.log('Commands:')
  for (const [name, description] of [...commands].sort(([a], [b]) => a.localeCompare(b))) {
    console.log(`  ${name.padEnd(28)} ${description}`.trimEnd())
  }
  const passThrough = ROUTES.find(
    (route) => route.command.length === 1 && route.command[0] === group,
  )
  if (passThrough?.owner === 'orch' || passThrough?.owner === 'hub') {
    console.log('\nOwner commands:')
    const ownerPath = passThrough.argv ?? []
    return entries[passThrough.owner](
      [...ownerPath, '--help'],
      invocationFor(ownerPath, passThrough.command),
    )
  }
  return 0
}

async function composite(
  route: NonNullable<ReturnType<typeof resolveRoute>>['route'],
  rest: string[],
  entries: BinaryEntries,
): Promise<number> {
  const parts = route.composite ?? []
  const seenOptions = new Set<string>()
  const partArguments = parts.map(() => [] as string[])
  let positionals = 0
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index]!
    if (!argument.startsWith('-') && positionals < (route.positionals?.length ?? 0)) {
      for (const args of partArguments) args.push(argument)
      positionals++
      continue
    }
    const option = argument.includes('=') ? argument.slice(0, argument.indexOf('=')) : argument
    seenOptions.add(option)
    const ownerIndexes = parts.flatMap((part, partIndex) =>
      part.options?.[option] === undefined ? [] : [partIndex],
    )
    if (!ownerIndexes.length) {
      console.error(`unknown composite option: ${argument}`)
      return 2
    }
    for (const ownerIndex of ownerIndexes) partArguments[ownerIndex]!.push(argument)
    if (parts[ownerIndexes[0]!]!.options?.[option] && !argument.includes('=')) {
      const value = rest[++index]
      if (value === undefined) {
        console.error(`option requires an argument: ${option}`)
        return 2
      }
      for (const ownerIndex of ownerIndexes) partArguments[ownerIndex]!.push(value)
    }
  }
  if (positionals !== (route.positionals?.length ?? 0)) {
    console.error(
      `expected ${route.positionals?.length ?? 0} composite argument(s), received ${positionals}`,
    )
    return 2
  }
  let result = 0
  for (const [index, part] of parts.entries()) {
    if (part.skipWithOption && seenOptions.has(part.skipWithOption)) continue
    console.error(`== ${part.label} ==`)
    const code = await entries[part.owner](
      [...part.argv, ...(part.fixedArguments ?? []), ...partArguments[index]!],
      invocationFor(part.argv, route.command),
    )
    if (code !== 0 && result === 0) result = code
    if (code !== 0 && !route.continueOnFailure) break
  }
  return result
}

/** Route public and hidden executable commands without publishing hidden commands in usage. */
export async function dispatchBinary(
  argv: string[],
  entries: BinaryEntries,
  version: () => string,
): Promise<number> {
  if (argv.length === 1 && argv[0] === '--version') {
    console.log(version())
    return 0
  }
  if (argv.length === 0) {
    topHelp()
    return 0
  }
  const split = splitLeadingOverrideFlags(argv)
  if ('refusal' in split) {
    console.error(split.refusal)
    return 2
  }
  if (Object.keys(split.flags).length > 0) {
    try {
      await entries.applyOverrideFlags(split.flags)
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      return 1
    }
  }
  const space = parseSpaceFlags(split.rest)
  if ('refusal' in space) {
    console.error(space.refusal)
    return 2
  }
  const workerResult = await entries.workerRecordRead?.(
    space.requested ? space.argv : argv,
    space.requested,
  )
  return (
    workerResult ?? withRequestedSpace(space.requested, () => dispatchCommand(space.argv, entries))
  )
}

async function dispatchCommand(input: string[], entries: BinaryEntries): Promise<number> {
  if (input.length === 0 || (input.length === 1 && helpRequested(input))) {
    topHelp()
    return 0
  }
  const [command, ...rest] = input
  if (command === BOTTEGA_ENTRY_PROTOCOL['run-exec'].compiledArguments[0])
    return entries.runExec(rest)
  if (command === BOTTEGA_ENTRY_PROTOCOL['ask-proxy'].compiledArguments[0])
    return entries.askProxy(rest)
  if (command === BOTTEGA_ENTRY_PROTOCOL['retrieval-search'].compiledArguments[0]) {
    await entries.retrievalSearch(rest)
    return Number(process.exitCode ?? 0)
  }
  if (command === BOTTEGA_ENTRY_PROTOCOL['check-attribution'].compiledArguments[0])
    return entries.checkAttribution(rest)
  if (command === BOTTEGA_ENTRY_PROTOCOL['schema-check'].compiledArguments[0])
    return entries.schemaCheck(rest)
  if (command === BOTTEGA_ENTRY_PROTOCOL['rung-runner'].compiledArguments[0])
    return entries.rungRunner(rest)
  const group = GROUPS.find(([name]) => name === command)
  if (group && input.length === 2 && helpRequested(input.slice(1))) {
    return groupHelp(command!, entries)
  }
  const resolved = resolveRoute(input)
  if (!resolved) {
    console.error(`unknown command: ${input.join(' ')}\nrun ${PLATFORM_SLUG} --help for usage`)
    return 2
  }
  if (helpRequested(resolved.rest) && HAND_PARSED_OWNERS.has(resolved.route.owner)) {
    if (resolved.route.owner === 'outbox') {
      const hasQualifiedId = resolved.rest.some((argument) => {
        const parsed = parseOutboxQualifiedId(argument)
        return !('refusal' in parsed)
      })
      if (!hasQualifiedId) return outboxHelp(resolved.route, entries)
    } else {
      console.log(routeHelp(resolved.route))
      return 0
    }
  }
  if (input[0] === 'task' && input[1] === 'new' && !helpRequested(input.slice(2))) {
    const admission = await entries.keylessCursorIdleAdmission('task new')
    if (admission.kind !== 'allow') {
      console.error(
        admission.kind === 'refuse'
          ? admission.message
          : `could not check idle cursors: ${admission.reason}; ${admission.remedy}`,
      )
      return 1
    }
  }
  if (resolved.route.owner === 'local') return reportLegacyCalls(resolved.rest)
  if (resolved.route.owner === 'storage') return dispatchStorage(resolved.rest, entries)
  if (resolved.route.owner === 'outbox') {
    const ownerPath = resolved.route.argv ?? []
    return dispatchOutbox(
      [...ownerPath, ...resolved.rest],
      entries,
      invocationFor(['outbox', ...ownerPath], resolved.route.command),
    )
  }
  if (resolved.route.owner === 'composite') return composite(resolved.route, resolved.rest, entries)
  const ownerArgv = [...(resolved.route.argv ?? []), ...resolved.rest]
  return entries[resolved.route.owner](
    ownerArgv,
    invocationFor(resolved.route.argv ?? [], resolved.route.command),
  )
}
