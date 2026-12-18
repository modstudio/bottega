// concern: on-demand services owned by a change tree
/** Starts declared tree services and safely stops their recorded process groups. */

import { closeSync, mkdirSync, openSync } from 'node:fs'
import { createConnection } from 'node:net'
import { basename, join } from 'node:path'
import { startBoundedSync, startDetachedProcessGroup } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LifecycleResourceRecord } from '../../../shared/lifecycle-contract.ts'
import { pidAlive, processStartTime } from '../../../shared/process-identity.ts'
import { refusal, renderRefusalLine } from '../../../shared/refusal.ts'
import { resolveStatePaths } from '../../../shared/state-directory.ts'
import { terminateProcessGroup } from '../idle-kill.ts'
import type { PhaseService } from '../recipe/recipe-schema.ts'
import { stepCommandPlan } from '../recipe/recipe-step.ts'
import type { RecipeAllocations } from '../recipe/tracked-recipe-types.ts'
import { writeChangeTreeChild } from './change-tree-child-write.ts'
import type { LifecycleService } from './lifecycle-service.ts'

const DEFAULT_READY_TIMEOUT_SECONDS = 30
const SERVICE_STOP_GRACE_MS = 5_000

type ServiceUndo = { pid: number; pgid: number; startedAt: string; log: string }
type ServiceChild = Pick<LifecycleResourceRecord, 'id' | 'kind' | 'name' | 'observed' | 'undo'>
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

export type ServiceStopIdentityDecision = 'stop' | 'absent' | 'reused'

/** Decide whether recorded identity permits signaling the process group. */
export function serviceStopIdentityDecision(input: {
  alive: boolean
  recordedStartTime: string
  observedStartTime: string | null
}): ServiceStopIdentityDecision {
  if (!input.alive) return 'absent'
  return input.observedStartTime === input.recordedStartTime ? 'stop' : 'reused'
}

function serviceUndo(child: ServiceChild): ServiceUndo | null {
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
  child: ServiceChild,
  deps: {
    alive(pid: number): boolean
    startTime(pid: number): string | null
    terminate(pid: number): Promise<{ exited: boolean; reason: string | null }>
  } = {
    alive: pidAlive,
    startTime: processStartTime,
    terminate: (pid) => terminateProcessGroup(pid, { graceMs: SERVICE_STOP_GRACE_MS }),
  },
): Promise<ChildUndoResult> {
  const undo = serviceUndo(child)
  if (!undo) return { ok: false, detail: 'recorded service undo facts are incomplete' }
  const decision = serviceStopIdentityDecision({
    alive: deps.alive(undo.pid),
    recordedStartTime: undo.startedAt,
    observedStartTime: deps.startTime(undo.pid),
  })
  if (decision !== 'stop') return { ok: true }
  const stopped = await deps.terminate(undo.pid)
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
      refusal(
        'tree.service-change-leased',
        `change ${taskKey} is held by another session`,
        { kind: 'edit', text: 'retry after the holder finishes' },
      ),
    ),
  )
}

type StartTreeServicesDeps = {
  now(): number
  sleep(ms: number): Promise<void>
  alive(pid: number): boolean
  startTime(pid: number): string | null
  probeTcp(port: number): Promise<boolean>
  probeExec(argv: string[], cwd: string, env: Record<string, string>): boolean
  spawn(argv: string[], cwd: string, env: Record<string, string>, log: string): SpawnedService
  terminateSpawn(pid: number): Promise<void>
  stop(child: ServiceChild): Promise<ChildUndoResult>
  logPath(treeName: string, serviceName: string): string
}

function safeLogPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]+/g, '_')
}

function defaultLogPath(treeName: string, serviceName: string): string {
  const directory = join(resolveStatePaths(process.env).orchestratorDirectory, 'tree-services')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  return join(directory, `${safeLogPart(treeName)}-${safeLogPart(serviceName)}.log`)
}

async function tcpReady(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port })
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

const defaultDeps: StartTreeServicesDeps = {
  now: Date.now,
  sleep: (ms) => Bun.sleep(ms),
  alive: pidAlive,
  startTime: processStartTime,
  probeTcp: tcpReady,
  probeExec: (argv, cwd, env) =>
    startBoundedSync(argv, { budget: 'process-table', cwd, env }).exitCode === 0,
  spawn: (argv, cwd, env, log) => {
    const fd = openSync(log, 'a', 0o600)
    try {
      const child = startDetachedProcessGroup(argv, { cwd, env, stdout: fd, stderr: fd })
      return { pid: child.pid, exitCode: () => child.exitCode }
    } finally {
      closeSync(fd)
    }
  },
  stop: stopRecordedTreeService,
  terminateSpawn: async (pid) => {
    await terminateProcessGroup(pid, { graceMs: SERVICE_STOP_GRACE_MS })
  },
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
  let written: ServiceChild = await writeChangeTreeChild(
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
  if (sameServiceUndo(written, undo)) return written
  written = await input.lifecycle.writeResourceObservation(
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
  return written
}

async function waitUntilReady(
  input: StartTreeServicesInput,
  declared: PhaseService,
  child: ServiceChild,
  spawned: SpawnedService,
  env: Record<string, string>,
  deps: StartTreeServicesDeps,
): Promise<void> {
  const timeoutSeconds = declared.readyTimeoutSeconds ?? DEFAULT_READY_TIMEOUT_SECONDS
  const deadlineMs = deps.now() + timeoutSeconds * 1_000
  const plan =
    'exec' in declared.ready
      ? stepCommandPlan(
          declared.ready.exec,
          undefined,
          { treeRoot: input.treeRoot, vars: input.vars },
          declared.name,
        )
      : null
  if (plan && !plan.ok) throw new Error(plan.reason)
  for (;;) {
    const ready =
      'tcp' in declared.ready
        ? await deps.probeTcp(input.allocations.ports[declared.ready.tcp]!)
        : deps.probeExec(plan!.argv, plan!.cwd, env)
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
    const stopped = await deps.stop(child)
    if (!stopped.ok) throw new Error(`service ${declared.name} cleanup failed: ${stopped.detail}`)
    await observeAbsent(input, child)
    const reason =
      decision === 'timed-out'
        ? `not ready in ${timeoutSeconds}s`
        : `exited with ${spawned.exitCode() ?? 'unknown'}`
    throw new Error(
      renderRefusalLine(
        refusal(
          'tree.service-not-ready',
          `phase start failed: service ${declared.name} ${reason}; see ${(child.undo as ServiceUndo).log}`,
          {
            kind: 'command',
            argv: [PLATFORM_SLUG, 'tree', 'start', input.treeRoot, '--service', declared.name],
          },
        ),
      ),
    )
  }
}

/** Start selected declared services in declaration order. */
export async function startTreeServices(
  input: StartTreeServicesInput,
  overrides: Partial<StartTreeServicesDeps> = {},
): Promise<StartTreeServiceResult[]> {
  const deps = { ...defaultDeps, ...overrides }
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
    )
    const undo = existing ? serviceUndo(existing) : null
    if (undo && deps.alive(undo.pid) && deps.startTime(undo.pid) === undo.startedAt) {
      results.push({ name: declared.name, status: 'already running' })
      continue
    }
    const plan = stepCommandPlan(
      declared.run,
      undefined,
      { treeRoot: input.treeRoot, vars: input.vars },
      declared.name,
    )
    if (!plan.ok) throw new Error(`phase start failed: service ${declared.name} ${plan.reason}`)
    const env = Object.fromEntries(
      Object.entries({ ...process.env, ...input.environment }).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    )
    const log = deps.logPath(input.treeName || basename(input.treeRoot), declared.name)
    const spawned = deps.spawn(plan.argv, plan.cwd, env, log)
    const startedAt = deps.startTime(spawned.pid)
    if (!startedAt) {
      await deps.terminateSpawn(spawned.pid)
      throw new Error(
        `phase start failed: service ${declared.name} process identity could not be observed; see ${log}`,
      )
    }
    const nextUndo = { pid: spawned.pid, pgid: spawned.pid, startedAt, log }
    let written: ServiceChild
    try {
      written = await recordStartedService(input, declared.name, nextUndo)
    } catch (error) {
      await deps.terminateSpawn(spawned.pid)
      throw error
    }
    await waitUntilReady(input, declared, written, spawned, env, deps)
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
    results.push({ name: declared.name, status: 'started' })
  }
  return results
}
