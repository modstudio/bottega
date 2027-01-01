// concern: on-demand services owned by a change tree
/** Starts declared tree services and safely stops their recorded process groups. */

import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { basename, dirname, join, resolve } from 'node:path'
import { startBoundedSync, startDetachedProcessGroup } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LifecycleResourceRecord } from '../../../shared/lifecycle-contract.ts'
import { pidAlive, processStartTime } from '../../../shared/process-identity.ts'
import { refusal, renderRefusalLine } from '../../../shared/refusal.ts'
import { resolveStatePaths } from '../../../shared/state-directory.ts'
import { type TerminateResult, terminateProcessGroup } from '../idle-kill.ts'
import type { PhaseService } from '../recipe/recipe-schema.ts'
import { stepCommandPlan } from '../recipe/recipe-step.ts'
import type { RecipeAllocations } from '../recipe/tracked-recipe-types.ts'
import { ancestorChain } from '../resources/session-process-anchoring.ts'
import { type ChangeTreeChild, writeChangeTreeChild } from './change-tree-child-write.ts'
import type { LifecycleService } from './lifecycle-service.ts'
import type { TreeServiceConfinement } from './tree-service-confinement.ts'
import { treeServiceLinuxParent, treeServiceLinuxWrapper } from './tree-service-linux-wrapper.ts'

const DEFAULT_READY_TIMEOUT_SECONDS = 30
const SERVICE_STOP_GRACE_MS = 5_000

type ServiceUndo = { pid: number; pgid: number; startedAt: string; log: string }
type RecordedService = Pick<LifecycleResourceRecord, 'id' | 'name' | 'observed' | 'undo'>
type ServiceChild = RecordedService & {
  kind: Extract<ChangeTreeChild['kind'], 'service'>
}
type ChildUndoResult = { ok: true } | { ok: false; detail: string }

export type ReadinessDecision = 'ready' | 'waiting' | 'timed-out' | 'exited'

/** Decide a readiness poll without observing a process, clock, or probe. */
export function serviceReadinessDecision(input: {
  ready: boolean
  alive: boolean
  nowMs: number
  deadlineMs: number
}): ReadinessDecision {
  if (!input.alive) return 'exited'
  if (input.ready) return 'ready'
  return input.nowMs >= input.deadlineMs ? 'timed-out' : 'waiting'
}

export type ServiceStopIdentityDecision = 'stop' | 'absent' | 'reused' | 'unknown'

/** Decide whether recorded identity permits signaling the process group. */
export function serviceStopIdentityDecision(input: {
  alive: boolean
  recordedStartTime: string
  observedStartTime: string | null
}): ServiceStopIdentityDecision {
  if (!input.alive) return 'absent'
  if (input.observedStartTime === null) return 'unknown'
  return input.observedStartTime === input.recordedStartTime ? 'stop' : 'reused'
}

function processGroupAlive(pgid: number): boolean {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) return false
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function serviceUndo(child: RecordedService): ServiceUndo | null {
  const undo = child.undo as Partial<ServiceUndo> | null
  if (
    !undo ||
    !Number.isSafeInteger(undo.pid) ||
    !Number.isSafeInteger(undo.pgid) ||
    typeof undo.startedAt !== 'string' ||
    typeof undo.log !== 'string'
  )
    return null
  return undo as ServiceUndo
}

/** Return recorded service groups whose surviving processes are still Bottega's to stop. */
export function ownServiceGroups(
  children: readonly RecordedService[],
  observations: {
    alive(pid: number): boolean
    groupAlive(pgid: number): boolean
    startTime(pid: number): string | null
  },
): Set<number> {
  const groups = new Set<number>()
  for (const child of children) {
    if (child.observed === 'absent') continue
    const undo = serviceUndo(child)
    if (!undo) continue
    const decision = serviceStopIdentityDecision({
      alive: observations.alive(undo.pid),
      recordedStartTime: undo.startedAt,
      observedStartTime: observations.startTime(undo.pid),
    })
    if (decision === 'stop' || (decision === 'absent' && observations.groupAlive(undo.pgid)))
      groups.add(undo.pgid)
  }
  return groups
}

const pathInside = (path: string, tree: string) => path === tree || path.startsWith(`${tree}/`)

export function filterProcessClaims(input: {
  tree: string
  cwdByPid: ReadonlyMap<number, string>
  processFacts: readonly { pid: number; ppid: number; pgid: number }[]
  excludedPids: ReadonlySet<number>
  ownGroups: ReadonlySet<number>
}): string[] {
  const processFacts = new Map(input.processFacts.map((fact) => [fact.pid, fact]))
  const inOwnGroup = (pid: number) => input.ownGroups.has(processFacts.get(pid)?.pgid ?? Number.NaN)
  const isOwn = (pid: number) =>
    input.ownGroups.size > 0 &&
    (inOwnGroup(pid) || ancestorChain(pid, input.processFacts).some(inOwnGroup))
  return [...input.cwdByPid]
    .filter(
      ([pid, cwd]) =>
        !input.excludedPids.has(pid) && pathInside(resolve(cwd), input.tree) && !isOwn(pid),
    )
    .map(([pid]) => String(pid))
}

function sameServiceUndo(child: ServiceChild, expected: ServiceUndo): boolean {
  const actual = serviceUndo(child)
  return (
    actual !== null &&
    actual.pid === expected.pid &&
    actual.pgid === expected.pgid &&
    actual.startedAt === expected.startedAt &&
    actual.log === expected.log
  )
}

export async function stopRecordedTreeService(
  child: RecordedService,
  deps: {
    alive(pid: number): boolean
    groupAlive(pgid: number): boolean
    startTime(pid: number): string | null
    terminate(pid: number, pgid: number): Promise<{ exited: boolean; reason: string | null }>
  } = {
    alive: pidAlive,
    groupAlive: processGroupAlive,
    startTime: processStartTime,
    terminate: (pid, pgid) =>
      terminateProcessGroup(pid, { graceMs: SERVICE_STOP_GRACE_MS, recordedPgid: pgid }),
  },
): Promise<ChildUndoResult> {
  const undo = serviceUndo(child)
  if (!undo) return { ok: false, detail: 'recorded service undo facts are incomplete' }
  const decision = serviceStopIdentityDecision({
    alive: deps.alive(undo.pid),
    recordedStartTime: undo.startedAt,
    observedStartTime: deps.startTime(undo.pid),
  })
  if (decision === 'unknown')
    return { ok: false, detail: `service pid ${undo.pid} start time could not be observed` }
  if (decision === 'reused') return { ok: true }
  if (decision === 'absent' && !deps.groupAlive(undo.pgid)) return { ok: true }
  const stopped = await deps.terminate(undo.pid, undo.pgid)
  return stopped.exited
    ? { ok: true }
    : { ok: false, detail: stopped.reason ?? 'service process group did not exit' }
}

type SpawnedService = { pid: number; exitCode(): number | null }

export type StartTreeServicesInput = {
  treeRoot: string
  treeName: string
  services: readonly PhaseService[]
  selected?: readonly string[]
  allocations: RecipeAllocations
  vars: Record<string, string>
  environment?: Record<string, string | undefined>
  confinement: TreeServiceConfinement
  changeId: string
  tree: { id: string; machine: string }
  ownerSession: string
  epoch: number
  destination: Parameters<LifecycleService['resources']>[1]
  lifecycle: LifecycleService
}

export type StartTreeServiceResult = { name: string; status: 'started' | 'already running' }

export function treeServiceLeaseHeldError(taskKey: string): Error {
  return new Error(
    renderRefusalLine(
      refusal('tree.service-change-leased', `change ${taskKey} is held by another session`, {
        kind: 'edit',
        text: 'retry after the holder finishes',
      }),
    ),
  )
}

type ServiceListener = { readonly fd: number; stop(closeActiveConnections: boolean): void }

type StartTreeServicesDeps = {
  closedNetwork: boolean
  listen(port: number): ServiceListener
  now(): number
  sleep(ms: number): Promise<void>
  alive(pid: number): boolean
  startTime(pid: number): string | null
  probeTcp(port: number): Promise<boolean>
  probeExec(argv: string[], cwd: string, env: Record<string, string>): boolean
  confine(argv: string[], env: Record<string, string>): Promise<string[]>
  spawn(
    argv: string[],
    cwd: string,
    env: Record<string, string>,
    log: string,
    extraDescriptors?: readonly number[],
  ): SpawnedService
  terminateSpawn(pid: number): Promise<TerminateResult>
  stop(child: ServiceChild): Promise<ChildUndoResult>
  logPath(treeName: string, serviceName: string): string
}

function safeLogPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]+/g, '_')
}

export function treeServiceLogDirectory(treeName: string): string {
  return join(
    resolveStatePaths(process.env).orchestratorDirectory,
    'tree-services',
    safeLogPart(treeName),
  )
}

export function treeServiceLogPath(treeName: string, serviceName: string): string {
  return join(treeServiceLogDirectory(treeName), `${safeLogPart(serviceName)}.log`)
}

function defaultLogPath(treeName: string, serviceName: string): string {
  const directory = treeServiceLogDirectory(treeName)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  return treeServiceLogPath(treeName, serviceName)
}

async function tcpAddressReady(host: '127.0.0.1' | '::1', port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    const socket = createConnection({ host, port })
    const finish = (ready: boolean) => {
      socket.destroy()
      resolve(ready)
    }
    socket.setTimeout(500)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

export async function tcpReady(port: number): Promise<boolean> {
  return (await tcpAddressReady('127.0.0.1', port)) || (await tcpAddressReady('::1', port))
}

const defaultDeps: StartTreeServicesDeps = {
  closedNetwork: false,
  // Bun exposes the listening fd at runtime. The bundled Bun types omit it.
  listen: (port) =>
    Bun.listen({
      hostname: '127.0.0.1',
      port,
      exclusive: true,
      socket: { data() {} },
    }) as Bun.TCPSocketListener & ServiceListener,
  now: Date.now,
  sleep: (ms) => Bun.sleep(ms),
  alive: pidAlive,
  startTime: processStartTime,
  probeTcp: tcpReady,
  probeExec: (argv, cwd, env) =>
    startBoundedSync(argv, { budget: 'process-table', cwd, env }).exitCode === 0,
  confine: async () => {
    throw new Error('tree service confinement was not bound')
  },
  spawn: (argv, cwd, env, log, extraDescriptors) => {
    const fd = openSync(log, 'a', 0o600)
    try {
      const child = startDetachedProcessGroup(argv, {
        cwd,
        env,
        stdout: fd,
        stderr: fd,
        ...(extraDescriptors?.length ? { extraDescriptors } : {}),
      })
      return { pid: child.pid, exitCode: () => child.exitCode }
    } finally {
      closeSync(fd)
    }
  },
  stop: stopRecordedTreeService,
  terminateSpawn: (pid) => terminateProcessGroup(pid, { graceMs: SERVICE_STOP_GRACE_MS }),
  logPath: defaultLogPath,
}

async function observeAbsent(input: StartTreeServicesInput, child: ServiceChild): Promise<void> {
  await input.lifecycle.writeResourceObservation(
    child.id,
    {
      session: input.ownerSession,
      epoch: input.epoch,
      machine: input.tree.machine,
      observed: 'absent',
      desired: 'released',
    },
    input.destination,
  )
}

async function recordStartedService(
  input: StartTreeServicesInput,
  name: string,
  undo: ServiceUndo,
): Promise<ServiceChild> {
  const created = await writeChangeTreeChild(
    {
      changeId: input.changeId,
      ownerSession: input.ownerSession,
      epoch: input.epoch,
      tree: input.tree,
      service: input.lifecycle,
      destination: input.destination,
    },
    { kind: 'service', name, undo },
  )
  const written: ServiceChild = { ...created, kind: 'service' }
  if (sameServiceUndo(written, undo)) return written
  const observed = await input.lifecycle.writeResourceObservation(
    written.id,
    {
      session: input.ownerSession,
      epoch: input.epoch,
      machine: input.tree.machine,
      observed: 'unknown',
      desired: 'present',
      undo,
    },
    input.destination,
  )
  return { ...observed, kind: 'service' }
}

async function waitUntilReady(
  declared: PhaseService,
  spawned: SpawnedService,
  probe: () => boolean | Promise<boolean>,
  deps: StartTreeServicesDeps,
): Promise<void> {
  const timeoutSeconds = declared.readyTimeoutSeconds ?? DEFAULT_READY_TIMEOUT_SECONDS
  const deadlineMs = deps.now() + timeoutSeconds * 1_000
  for (;;) {
    const probed = probe()
    const ready = typeof probed === 'boolean' ? probed : await probed
    const decision = serviceReadinessDecision({
      ready,
      alive: deps.alive(spawned.pid),
      nowMs: deps.now(),
      deadlineMs,
    })
    if (decision === 'ready') return
    if (decision === 'waiting') {
      await deps.sleep(100)
      continue
    }
    const reason =
      decision === 'timed-out'
        ? `not ready in ${timeoutSeconds}s`
        : `exited with ${spawned.exitCode() ?? 'unknown'}`
    throw new Error(reason)
  }
}

function serviceEnvironment(
  allocation: Record<string, string | undefined>,
): Record<string, string> {
  const minimal = Object.fromEntries(
    ['PATH', 'HOME', 'TMPDIR', 'LANG'].flatMap((key) =>
      process.env[key] === undefined ? [] : [[key, process.env[key]!]],
    ),
  )
  return Object.fromEntries(
    Object.entries({ ...minimal, ...allocation }).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  )
}

function serviceAlreadyRunning(
  child: ServiceChild | undefined,
  deps: Pick<StartTreeServicesDeps, 'alive' | 'startTime'>,
): boolean {
  const undo = child ? serviceUndo(child) : null
  return Boolean(
    undo &&
      serviceStopIdentityDecision({
        alive: deps.alive(undo.pid),
        recordedStartTime: undo.startedAt,
        observedStartTime: deps.startTime(undo.pid),
      }) === 'stop',
  )
}

function commandPlans(input: StartTreeServicesInput, declared: PhaseService) {
  const context = { treeRoot: input.treeRoot, vars: input.vars }
  const launch = stepCommandPlan(declared.run, undefined, context, declared.name)
  if (!launch.ok) throw new Error(`phase start failed: service ${declared.name} ${launch.reason}`)
  const readiness =
    'exec' in declared.ready
      ? stepCommandPlan(declared.ready.exec, undefined, context, declared.name)
      : null
  if (readiness && !readiness.ok) throw new Error(readiness.reason)
  return { launch, readiness }
}

function openServicePort(declared: PhaseService, port: number, deps: StartTreeServicesDeps) {
  try {
    return deps.listen(port)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
    throw new Error(
      renderRefusalLine(
        refusal('tree.service-port-busy', `service ${declared.name} port ${port} is busy`, {
          kind: 'edit',
          text: `stop the process listening on port ${port}, then retry tree start`,
        }),
      ),
    )
  }
}

async function launchLinuxService(
  input: StartTreeServicesInput,
  declared: PhaseService,
  plans: ReturnType<typeof commandPlans>,
  env: Record<string, string>,
  deps: StartTreeServicesDeps,
) {
  const { launch, readiness } = plans
  const log = deps.logPath(input.treeName || basename(input.treeRoot), declared.name)
  const marker = join(dirname(log), `${randomUUID()}.ready`)
  const portNumbers = [...new Set(declared.ports ?? [])].map(
    (name) => input.allocations.ports[name]!,
  )
  const wrapper = treeServiceLinuxWrapper({
    argv: launch.argv,
    ports: portNumbers.map((port, index) => ({ port, fd: index + 3 })),
    readiness:
      'tcp' in declared.ready ? { port: input.allocations.ports[declared.ready.tcp]! } : readiness!,
    marker,
  })
  const argv = treeServiceLinuxParent(await deps.confine(['bash', '-c', wrapper], env))
  const listeners: ServiceListener[] = []
  try {
    for (const port of portNumbers) listeners.push(openServicePort(declared, port, deps))
    rmSync(marker, { force: true })
    const spawned = deps.spawn(
      argv,
      launch.cwd,
      env,
      log,
      listeners.map(({ fd }) => fd),
    )
    return { spawned, log, probe: () => existsSync(marker), marker }
  } finally {
    for (const listener of listeners) listener.stop(true)
  }
}

async function launchService(
  input: StartTreeServicesInput,
  declared: PhaseService,
  deps: StartTreeServicesDeps,
) {
  const plans = commandPlans(input, declared)
  const env = serviceEnvironment(input.environment ?? {})
  if (deps.closedNetwork) return launchLinuxService(input, declared, plans, env, deps)
  const launchArgv = await deps.confine(plans.launch.argv, env)
  const readinessPlan = plans.readiness
    ? { ...plans.readiness, argv: await deps.confine(plans.readiness.argv, env) }
    : null
  const log = deps.logPath(input.treeName || basename(input.treeRoot), declared.name)
  const spawned = deps.spawn(launchArgv, plans.launch.cwd, env, log)
  const probe = () =>
    'tcp' in declared.ready
      ? deps.probeTcp(input.allocations.ports[declared.ready.tcp]!)
      : deps.probeExec(readinessPlan!.argv, readinessPlan!.cwd, env)
  return { spawned, log, probe, marker: null }
}

async function readinessFailure(
  input: StartTreeServicesInput,
  declared: PhaseService,
  written: ServiceChild,
  undo: ServiceUndo,
  cause: unknown,
  deps: StartTreeServicesDeps,
): Promise<never> {
  const stopped = await deps.stop(written)
  await observeAbsent(input, written)
  const reason = cause instanceof Error ? cause.message : String(cause)
  const cleanup = stopped.ok ? 'group exited: true' : `group exited: false (${stopped.detail})`
  throw new Error(
    renderRefusalLine(
      refusal(
        'tree.service-not-ready',
        `phase start failed: service ${declared.name} ${reason}; ${cleanup}; see ${undo.log}`,
        {
          kind: 'command',
          argv: [PLATFORM_SLUG, 'tree', 'start', input.treeRoot, '--service', declared.name],
        },
      ),
    ),
  )
}

async function recordAndWaitForService(
  input: StartTreeServicesInput,
  declared: PhaseService,
  { spawned, log, probe }: Awaited<ReturnType<typeof launchService>>,
  deps: StartTreeServicesDeps,
): Promise<ServiceChild> {
  const startedAt = deps.startTime(spawned.pid)
  if (!startedAt) {
    const stopped = await deps.terminateSpawn(spawned.pid)
    throw new Error(
      `phase start failed: service ${declared.name} process identity could not be observed; group exited: ${stopped.exited}; see ${log}`,
    )
  }
  const undo = { pid: spawned.pid, pgid: spawned.pid, startedAt, log }
  let written: ServiceChild
  try {
    written = await recordStartedService(input, declared.name, undo)
  } catch (error) {
    const stopped = await deps.terminateSpawn(spawned.pid)
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; group exited: ${stopped.exited}`,
    )
  }
  try {
    await waitUntilReady(declared, spawned, probe, deps)
  } catch (cause) {
    return readinessFailure(input, declared, written, undo, cause, deps)
  }
  return written
}

async function startOneService(
  input: StartTreeServicesInput,
  declared: PhaseService,
  existing: ServiceChild | undefined,
  deps: StartTreeServicesDeps,
): Promise<StartTreeServiceResult> {
  if (serviceAlreadyRunning(existing, deps))
    return { name: declared.name, status: 'already running' }
  const launched = await launchService(input, declared, deps)
  let written: ServiceChild
  try {
    written = await recordAndWaitForService(input, declared, launched, deps)
  } finally {
    if (launched.marker) rmSync(launched.marker, { force: true })
  }
  await input.lifecycle.writeResourceObservation(
    written.id,
    {
      session: input.ownerSession,
      epoch: input.epoch,
      machine: input.tree.machine,
      observed: 'present',
    },
    input.destination,
  )
  return { name: declared.name, status: 'started' }
}

/** Start selected declared services in declaration order. */
export async function startTreeServices(
  input: StartTreeServicesInput,
  overrides: Partial<StartTreeServicesDeps> = {},
): Promise<StartTreeServiceResult[]> {
  const deps = {
    ...defaultDeps,
    closedNetwork: input.confinement.closedNetwork,
    confine: input.confinement.launch,
    ...overrides,
  }
  const selected = new Set(input.selected ?? input.services.map((service) => service.name))
  const unknown = [...selected].filter(
    (name) => !input.services.some((service) => service.name === name),
  )
  if (unknown.length)
    throw new Error(
      `unknown tree service ${unknown.join(', ')}; choose: ${input.services.map((service) => service.name).join(', ')}`,
    )
  const children = (
    await input.lifecycle.resources({ changeId: input.changeId }, input.destination)
  ).filter((child) => child.parentId === input.tree.id && child.kind === 'service')
  const results: StartTreeServiceResult[] = []
  for (const declared of input.services) {
    if (!selected.has(declared.name)) continue
    const existing = children.find(
      (child) => child.name === declared.name && child.observed !== 'absent',
    ) as ServiceChild | undefined
    results.push(await startOneService(input, declared, existing, deps))
  }
  return results
}
