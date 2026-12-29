import { Database } from 'bun:sqlite'
import { FROZEN_ENV_NAMES, PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { PublicCommandInvocation } from '../../../shared/commander-public-path.ts'
import { installationVersionText } from '../../../shared/install-root.ts'
import { COLLECTION_COMMANDS, collect } from '../collect/collect.ts'
import type { OverrideFlags } from '../refusal-override/refusal-override-request.ts'

function versionCommand(): number {
  try {
    console.log(installationVersionText(import.meta.dir, process.env))
    return 0
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }
}

async function initDatabaseCommand(argv: string[]): Promise<number> {
  if (argv.length !== 1) {
    console.error(`unrecognized argument\nworking form: ${PLATFORM_SLUG} machine init-db`)
    return 1
  }
  try {
    await registerFrontDoorRuntime()
    const { initializeDatabase } = await import('../database/db.ts')
    console.log(initializeDatabase())
    return 0
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }
}

async function fullCli(
  argv: string[],
  storeFree: boolean,
  invocation?: PublicCommandInvocation,
): Promise<number> {
  const { recoverMissingWorkingDirectory } = await import('../database/database-location.ts')
  recoverMissingWorkingDirectory()
  await registerFrontDoorRuntime()
  if (!storeFree && argv[0] !== 'migrate' && argv[0] !== 'update') {
    const { ensureDatabase } = await import('../database/db.ts')
    ensureDatabase()
  }
  const { recordInvocationSession, run } = await import('./program.ts')
  if (!storeFree) recordInvocationSession(argv)
  return run(argv, invocation)
}

/** The one outer-boundary decision that keeps informational invocations store-free. */
export function isHelpShapedInvocation(argv: string[]): boolean {
  return (
    argv.length === 0 ||
    argv[0] === 'help' ||
    argv.includes('--help') ||
    argv.includes('-h') ||
    argv.includes('--version')
  )
}

/** Informational commands that neither need nor stamp the orchestrator store. */
export function isStoreFreeInvocation(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    isHelpShapedInvocation(argv) ||
    (argv[0] === 'record' && argv[1] === 'use') ||
    (argv[0] === 'setup' &&
      (argv[1] === undefined ||
        argv[1] === 'apply' ||
        argv[1] === 'plan' ||
        argv[1] === 'restore')) ||
    (argv[0] === 'setup' && argv[1] === 'facts') ||
    (argv[0] === 'test-substance' && argv[1] === 'judge') ||
    (argv[0] === 'board-head' && argv[1] === 'judge') ||
    (argv[0] === 'hub-import' && argv[1] === 'judge') ||
    (argv[0] === 'task-shape' && argv[1] === 'judge') ||
    (argv[0] === 'release' && argv[1] === 'check') ||
    argv[0] === 'mcp-relay' ||
    (argv[0] === 'mcp' && argv[1] === 'relay') ||
    argv[0] === 'journal' ||
    (argv[0] === 'migrate' && argv.includes('--dry-run')) ||
    argv[0] === 'store-path' ||
    (argv[0] === 'load' && argv[1] === 'sample') ||
    (argv[0] === 'config' && (argv[1] === 'get' || argv[1] === 'list')) ||
    (argv[0] === 'gate' &&
      argv[1] === 'check' &&
      argv.includes('--enabled') &&
      Boolean(env[FROZEN_ENV_NAMES.gateFacts]))
  )
}

export function storeFreeInvocationArgv(
  argv: string[],
  invocation?: PublicCommandInvocation,
): string[] {
  return invocation ? [...invocation.publicPath, ...argv.slice(invocation.ownerPath.length)] : argv
}

async function degradedCollection(argv: string[], error: unknown): Promise<number> {
  const reason = error instanceof Error ? error.message : String(error)
  console.error(`orch: degraded collection mode because the full CLI could not load: ${reason}`)
  try {
    // BOTTEGA_ORCHESTRATOR_DB is always passed to detached workers. Keep that emergency seam
    // independent of the ordinary resolver so collection still works while a
    // neighboring source file is temporarily broken during an edit.
    const path =
      process.env.BOTTEGA_ORCHESTRATOR_DB ||
      (await import('../database/database-location.ts')).DB_PATH
    const database = new Database(path, { readonly: true })
    // The degraded path is deliberately only collection: output and status,
    // not scoring advice that would require loading the job/router graph.
    await collect(database, argv[0] === 'result' ? [...argv, '--quiet'] : argv)
    return 0
  } catch (collectionError) {
    console.error(
      collectionError instanceof Error ? collectionError.message : String(collectionError),
    )
    return 1
  }
}

export async function main(argv: string[], invocation?: PublicCommandInvocation): Promise<number> {
  return cliEntry(argv, (args, storeFree) => fullCli(args, storeFree, invocation), invocation)
}

export type KeylessCursorIdleCheck =
  | { kind: 'allow' }
  | { kind: 'refuse'; message: string }
  | { kind: 'failed'; reason: string; remedy: string }

async function registerFrontDoorRuntime(): Promise<void> {
  const { registerStandardRuntime } = await import('../runtime/runtime-registration.ts')
  registerStandardRuntime()
}

/** Installs the leading override flags; the request reads the store, so the runtime registers first. */
export async function applyLeadingOverrideFlags(flags: OverrideFlags): Promise<void> {
  await registerFrontDoorRuntime()
  const { applyOverrideFlags } = await import('../refusal-override/refusal-override-pass.ts')
  const { db } = await import('../database/db.ts')
  const { readStoredPermissionLists } = await import(
    '../refusal-override/refusal-override-rules.ts'
  )
  await applyOverrideFlags(flags, db, readStoredPermissionLists)
}

export async function keylessCursorIdleAdmission(
  action: 'task new',
): Promise<KeylessCursorIdleCheck> {
  try {
    await registerFrontDoorRuntime()
    const { checkKeylessCursorIdleAdmission } = await import(
      '../session/keyless-cursor-idle-admission.ts'
    )
    const decision = await checkKeylessCursorIdleAdmission(action)
    return decision.kind === 'refuse'
      ? { kind: 'refuse', message: decision.message }
      : { kind: 'allow' }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return {
      kind: 'failed',
      reason,
      remedy: /^cleared by:/m.test(reason)
        ? 'follow the remedy in the failure reason above'
        : `retry ${PLATFORM_SLUG} ${action}`,
    }
  }
}

type FullCliEntry = (argv: string[], storeFree: boolean) => Promise<number>

async function cliEntry(
  argv: string[],
  enterFullCli: FullCliEntry,
  invocation?: PublicCommandInvocation,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const storeFree =
    isStoreFreeInvocation(argv, env) ||
    (invocation !== undefined &&
      isStoreFreeInvocation(storeFreeInvocationArgv(argv, invocation), env))
  if (argv.length === 1 && argv[0] === '--version') return versionCommand()
  if (argv[0] === 'init-db' && !storeFree) return initDatabaseCommand(argv)
  try {
    return await enterFullCli(argv, storeFree)
  } catch (error) {
    // The ask concern owns the identity of its own invocation; the CLI surface reads it for
    // the one thing it decides here, so a failure before the ask action — a store this
    // process may not open, say — still reaches the run's scratch directory.
    const { isAskServerInvocation } = await import('../ask/ask-invocation.ts')
    if (isAskServerInvocation(argv, invocation)) {
      const { writeAskServerFailure } = await import('../ask/ask-failure.ts')
      writeAskServerFailure(error)
    }
    if (COLLECTION_COMMANDS.has(argv[0] ?? '')) return degradedCollection(argv, error)
    try {
      const { exitCodeFor, lockedStoreMessage } = await import('./program.ts')
      console.error(await lockedStoreMessage(error, { argv }))
      return exitCodeFor(error)
    } catch {
      console.error(error instanceof Error ? error.message : String(error))
      return 1
    }
  }
}

/** Test-only seam proving the executable entry passes store freedom into CLI loading. */
export function runCliEntryForTest(
  argv: string[],
  enterFullCli: FullCliEntry,
  invocation?: PublicCommandInvocation,
  env?: NodeJS.ProcessEnv,
): Promise<number> {
  return cliEntry(argv, enterFullCli, invocation, env)
}

/** Structured owner output for the product front door's composite outbox listing. */
export async function outboxEntries(
  limit: number,
  after: number,
): Promise<Record<string, unknown>[]> {
  await registerFrontDoorRuntime()
  const { ensureDatabase, db } = await import('../database/db.ts')
  ensureDatabase()
  const { quarantinedOutboxRows, quarantinedOutboxRowSummary } = await import(
    '../record/outbox-quarantine.ts'
  )
  return quarantinedOutboxRows(db(), limit, after).map(quarantinedOutboxRowSummary)
}

/** Structured owner output for the product front door's composite storage report. */
export async function tableStorageEntries() {
  await registerFrontDoorRuntime()
  const { ensureDatabase } = await import('../database/db.ts')
  ensureDatabase()
  const report = await (
    await import('../monitor/table-storage-report.ts')
  ).orchestratorTableStorage()
  const { orchestratorTableLifecycles } = await import('../database/storage-lifecycle.ts')
  const { hostedTableLifecycles } = await import('../../../shared/record/storage-lifecycle.ts')
  let resources: unknown
  let resourcesText: string | undefined
  let resourceError: string | undefined
  try {
    const { formatStorageReport, storageReport } = await import('../monitor/storage-report.ts')
    const report = await storageReport()
    resources = report
    resourcesText = formatStorageReport(report)
  } catch (error) {
    resourceError = error instanceof Error ? error.message : String(error)
  }
  return {
    ...report,
    declarations: [...orchestratorTableLifecycles, ...hostedTableLifecycles],
    resources,
    resourcesText,
    resourceError,
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
