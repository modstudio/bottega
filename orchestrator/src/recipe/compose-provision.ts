// concern: built-in Compose lifecycle adapter
/** Inventories and executes the pure Compose plan on the host with bounded commands. */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { db } from '../database/db.ts'
import { projects } from '../project/projects.ts'
import { DOCKER_EXECUTABLE } from '../resources/docker-executable.ts'
import { dockerRunResources } from '../resources/docker-resources.ts'
import { type ComposeCommandPlan, composeCommandPlan } from './compose-provision-plan.ts'
import type { TrackedRecipe } from './recipe-schema.ts'
import type { StepResult } from './recipe-step.ts'

const COMPOSE_INVENTORY_TIMEOUT_MS = 10_000
const COMPOSE_OPERATION_TIMEOUT_MS = 120_000

export type ComposeProcessOutput = {
  exitCode: number | null
  stdout: Uint8Array
  stderr: string
  timedOut?: boolean
}

export type ComposeSpawn = (
  argv: string[],
  cwd: string,
  options: { timeoutMs: number },
) => ComposeProcessOutput

export function composeContext(input: {
  runId: string
  treeRoot: string
  commandRoot?: string
  treeExists?: boolean
  explicitProjectName?: string
}):
  | {
      ok: true
      context: ComposeContext
    }
  | { ok: false; failure: StepResult } {
  const owner = db()
    .query(
      `SELECT COALESCE(r.parent_run_record_id,r.record_id) root_run_record_id,p.name project_name
       FROM run r JOIN project p ON p.record_id=r.project_record_id WHERE r.record_id=?`,
    )
    .get(input.runId) as { root_run_record_id: string; project_name: string } | null
  if (!owner)
    return {
      ok: false,
      failure: result(
        'verify',
        'refused',
        `run ${input.runId} has no registered project; attach it to a project and retry`,
      ),
    }
  const inventory = dockerRunResources(projects().map((project) => project.path))
  if (!inventory.ascertainable)
    return {
      ok: false,
      failure: result('verify', 'failed', `${inventory.reason}; restore Docker access and retry`),
    }
  const mainComposeProjects = new Set(
    inventory.resources.flatMap((resource) =>
      resource.mainCheckout && resource.composeProject ? [resource.composeProject] : [],
    ),
  )
  for (const container of inventory.composeContainers ?? []) {
    if (container.mainCheckout) mainComposeProjects.add(container.composeProject)
  }
  return {
    ok: true,
    context: {
      ...input,
      projectName: owner.project_name,
      rootRunId: owner.root_run_record_id,
      ...(input.explicitProjectName ? { explicitProjectName: input.explicitProjectName } : {}),
      mainComposeProjects: [...mainComposeProjects],
    },
  }
}

const defaultSpawn: ComposeSpawn = (argv, cwd, options) => {
  const process = Bun.spawnSync(argv, {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: options.timeoutMs,
    killSignal: 'SIGKILL',
  })
  return {
    exitCode: process.exitCode,
    stdout: process.stdout,
    stderr: process.stderr.toString(),
    timedOut: process.signalCode === 'SIGKILL',
  }
}

type ComposeContext = {
  treeRoot: string
  commandRoot?: string
  projectName: string
  rootRunId: string
  explicitProjectName?: string
  mainComposeProjects: readonly string[]
  treeExists?: boolean
}

type ComposeResource = { kind: 'container' | 'volume' | 'network'; name: string }

function result(
  phase: StepResult['phase'],
  status: StepResult['status'],
  detail = '',
  argv: string[] | null = null,
): StepResult {
  return {
    name: 'compose',
    phase,
    status,
    exitCode: status === 'ok' ? 0 : null,
    argv,
    detail,
    durationMs: 0,
  }
}

function commandText(argv: readonly string[]): string {
  return argv.join(' ')
}

function run(
  argv: string[],
  cwd: string,
  timeoutMs: number,
  spawn: ComposeSpawn,
): ComposeProcessOutput {
  try {
    return spawn(argv, cwd, { timeoutMs })
  } catch {
    return { exitCode: null, stdout: new Uint8Array(), stderr: '' }
  }
}

function inventory(
  projectName: string,
  cwd: string,
  spawn: ComposeSpawn,
): { resources: ComposeResource[] } | { failure: StepResult } {
  const commands: { kind: ComposeResource['kind']; argv: string[] }[] = [
    {
      kind: 'container',
      argv: [
        DOCKER_EXECUTABLE,
        'ps',
        '-a',
        '--filter',
        `label=com.docker.compose.project=${projectName}`,
        '--format',
        '{{.Names}}',
      ],
    },
    {
      kind: 'volume',
      argv: [
        DOCKER_EXECUTABLE,
        'volume',
        'ls',
        '--filter',
        `label=com.docker.compose.project=${projectName}`,
        '--format',
        '{{.Name}}',
      ],
    },
    {
      kind: 'network',
      argv: [
        DOCKER_EXECUTABLE,
        'network',
        'ls',
        '--filter',
        `label=com.docker.compose.project=${projectName}`,
        '--format',
        '{{.Name}}',
      ],
    },
  ]
  const resources: ComposeResource[] = []
  for (const command of commands) {
    const inspected = run(command.argv, cwd, COMPOSE_INVENTORY_TIMEOUT_MS, spawn)
    const remedy = `verify Docker is running, then retry or run docker compose -p ${projectName} down --volumes`
    if (inspected.timedOut) {
      return {
        failure: result(
          'verify',
          'failed',
          `${commandText(command.argv)} timed out after ${COMPOSE_INVENTORY_TIMEOUT_MS}ms; ${remedy}`,
          command.argv,
        ),
      }
    }
    if (inspected.exitCode !== 0) {
      return {
        failure: result(
          'verify',
          'failed',
          `${commandText(command.argv)} failed; ${remedy}`,
          command.argv,
        ),
      }
    }
    resources.push(
      ...new TextDecoder()
        .decode(inspected.stdout)
        .split(/\r?\n/)
        .map((name) => name.trim())
        .filter(Boolean)
        .map((name) => ({ kind: command.kind, name })),
    )
  }
  return { resources }
}

function removeOwnedImages(projectName: string, cwd: string, spawn: ComposeSpawn): string[] {
  const listed = run(
    [
      DOCKER_EXECUTABLE,
      'image',
      'ls',
      '--filter',
      `label=com.docker.compose.project=${projectName}`,
      '--format',
      '{{.Repository}}:{{.Tag}}\t{{.ID}}',
    ],
    cwd,
    COMPOSE_INVENTORY_TIMEOUT_MS,
    spawn,
  )
  if (listed.exitCode !== 0 || listed.timedOut)
    return [
      `could not list images for Compose project ${projectName}: ${listed.stderr || 'docker image ls failed'}`,
    ]
  const failures: string[] = []
  const lines = new TextDecoder().decode(listed.stdout).trim().split('\n').filter(Boolean)
  for (const line of lines) {
    const [tag, id] = line.split('\t')
    const [repository, imageTag] = tag?.split(':') ?? []
    const image = repository === '<none>' || imageTag === '<none>' ? id : tag
    if (!image) continue
    const removed = run(
      [DOCKER_EXECUTABLE, 'image', 'rm', image],
      cwd,
      COMPOSE_OPERATION_TIMEOUT_MS,
      spawn,
    )
    if (removed.exitCode !== 0 || removed.timedOut)
      failures.push(
        `could not remove image ${image}: ${removed.stderr || 'docker image rm failed'}`,
      )
  }
  return failures
}

function preparedPlan(
  recipe: TrackedRecipe,
  context: ComposeContext,
): { ok: true; plan: ComposeCommandPlan | null } | { ok: false; failure: StepResult } {
  try {
    return {
      ok: true,
      plan: composeCommandPlan({
        recipe,
        projectName: context.projectName,
        rootRunId: context.rootRunId,
        explicitProjectName: context.explicitProjectName,
        mainComposeProjects: context.mainComposeProjects,
      }),
    }
  } catch (error) {
    return {
      ok: false,
      failure: result('run', 'refused', String((error as Error)?.message ?? error)),
    }
  }
}

export function createCompose(
  recipe: TrackedRecipe,
  context: ComposeContext,
  spawn: ComposeSpawn = defaultSpawn,
  recordOwnership: () => void = () => {},
): { step: StepResult; owned: boolean } {
  const prepared = preparedPlan(recipe, context)
  if (!prepared.ok) return { step: prepared.failure, owned: false }
  if (!prepared.plan) return { step: result('run', 'ok'), owned: false }
  const { plan } = prepared
  const existing = inventory(plan.projectName, context.treeRoot, spawn)
  if ('failure' in existing) return { step: existing.failure, owned: false }
  if (existing.resources.length) {
    return {
      step: result(
        'run',
        'refused',
        `Compose project ${plan.projectName} already has resources (${existing.resources.map((resource) => resource.name).join(', ')}); run docker compose -p ${plan.projectName} down --volumes and retry`,
      ),
      owned: false,
    }
  }
  recordOwnership()
  const executed = run(plan.up, context.treeRoot, COMPOSE_OPERATION_TIMEOUT_MS, spawn)
  if (executed.timedOut) {
    return {
      step: result(
        'run',
        'failed',
        `${commandText(plan.up)} timed out after ${COMPOSE_OPERATION_TIMEOUT_MS}ms; run docker compose -p ${plan.projectName} down --volumes and retry`,
        plan.up,
      ),
      owned: true,
    }
  }
  return {
    step:
      executed.exitCode === 0
        ? result('run', 'ok', '', plan.up)
        : result(
            'run',
            'failed',
            `${commandText(plan.up)} failed; run docker compose -p ${plan.projectName} down --volumes and retry`,
            plan.up,
          ),
    owned: true,
  }
}

export function downCompose(
  recipe: TrackedRecipe,
  context: ComposeContext,
  owned: boolean | undefined,
  spawn: ComposeSpawn = defaultSpawn,
): StepResult {
  const prepared = preparedPlan(recipe, context)
  if (!prepared.ok) return { ...prepared.failure, phase: 'undo' }
  if (!prepared.plan) return result('undo', 'ok')
  const { plan } = prepared
  if (!owned) {
    return result(
      'undo',
      'ok',
      owned === false
        ? `Compose project ${plan.projectName} was not created by this lifecycle and was kept`
        : `Compose project ${plan.projectName} has no recorded ownership and was kept`,
    )
  }
  const argv = plan.down
  const cwd = mkdtempSync(join(tmpdir(), 'orch-compose-down-'))
  let executed: ComposeProcessOutput
  let remaining: ReturnType<typeof inventory>
  let imageFailures: string[] = []
  try {
    executed = run(argv, cwd, COMPOSE_OPERATION_TIMEOUT_MS, spawn)
    remaining = inventory(plan.projectName, cwd, spawn)
    if (
      executed.exitCode === 0 &&
      !executed.timedOut &&
      !('failure' in remaining) &&
      remaining.resources.length === 0
    )
      imageFailures = removeOwnedImages(plan.projectName, cwd, spawn)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
  if ('failure' in remaining) return remaining.failure
  if (remaining.resources.length) {
    return result(
      'verify',
      'failed',
      `Compose project ${plan.projectName} still has resources after down: ${remaining.resources.map((resource) => `${resource.kind} ${resource.name}`).join(', ')}; remove them and retry teardown`,
      argv,
    )
  }
  if (executed.timedOut) {
    return result(
      'undo',
      'failed',
      `${commandText(argv)} timed out after ${COMPOSE_OPERATION_TIMEOUT_MS}ms; run docker compose -p ${plan.projectName} down --volumes --remove-orphans and retry`,
      argv,
    )
  }
  if (executed.exitCode !== 0) {
    return result(
      'undo',
      'failed',
      `${commandText(argv)} failed; run docker compose -p ${plan.projectName} down --volumes --remove-orphans and retry`,
      argv,
    )
  }
  return result('verify', 'ok', imageFailures.join('; '), argv)
}
