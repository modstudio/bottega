// concern: machine sleep quiesce adapter
/** Stops and restores Bottega user services and active project Compose stacks without sudo. */

import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { MACHINE_SLEEP_SCHEDULE_LABEL, SYSTEMD_UNITS } from '../../../shared/schedule-policy.ts'
import { DOCKER_EXECUTABLE } from '../resources/docker-executable.ts'
import type { QuiescedResources } from './machine-sleep-executor.ts'

type ComposeStack = { project: string; cwd: string }

function run(argv: string[], cwd?: string): string {
  const result = startBoundedSync(argv, { budget: 'process-table', cwd })
  if (result.exitCode === 0) return result.stdout.toString()
  const detail = `${result.stdout.toString()}${result.stderr.toString()}`.trim()
  throw new Error(`${argv.join(' ')} failed${detail ? `: ${detail}` : ''}`)
}

function stackKey(stack: ComposeStack): string {
  return JSON.stringify(stack)
}

function activeBottegaUnits(systemctl: string): string[] {
  const sleepUnits = new Set<string>(SYSTEMD_UNITS[MACHINE_SLEEP_SCHEDULE_LABEL])
  const candidates = new Set(
    Object.values(SYSTEMD_UNITS)
      .flat()
      .filter((unit) => unit.endsWith('.service') && !sleepUnits.has(unit)),
  )
  return run([
    systemctl,
    '--user',
    'list-units',
    '--type=service',
    '--state=running',
    '--no-legend',
  ])
    .split('\n')
    .map((line) => line.trim().split(/\s+/, 1)[0])
    .filter((unit): unit is string => Boolean(unit && candidates.has(unit)))
}

function activeComposeStacks(): ComposeStack[] {
  if (!Bun.which(DOCKER_EXECUTABLE)) return []
  const output = run([
    DOCKER_EXECUTABLE,
    'ps',
    '--format',
    '{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.project.working_dir"}}',
  ])
  const unique = new Map<string, ComposeStack>()
  for (const line of output.trim().split('\n')) {
    if (!line) continue
    const [project, cwd] = line.split('\t')
    if (project && cwd) unique.set(`${project}\0${cwd}`, { project, cwd })
  }
  return [...unique.values()]
}

export async function restoreMachineSleepResources(resources: QuiescedResources): Promise<void> {
  for (const encoded of resources.composeStacks) {
    const stack = JSON.parse(encoded) as ComposeStack
    run([DOCKER_EXECUTABLE, 'compose', '-p', stack.project, 'start'], stack.cwd)
  }
  const systemctl = Bun.which('systemctl')
  if (resources.userUnits.length && !systemctl) throw new Error('systemctl is unavailable')
  for (const unit of resources.userUnits) run([systemctl!, '--user', 'start', unit])
}

export async function quiesceMachineForSleep(): Promise<QuiescedResources> {
  const resources: QuiescedResources = { userUnits: [], composeStacks: [] }
  try {
    const systemctl = Bun.which('systemctl')
    if (!systemctl) throw new Error('systemctl is unavailable')
    for (const unit of activeBottegaUnits(systemctl)) {
      run([systemctl, '--user', 'stop', unit])
      resources.userUnits.push(unit)
    }
    for (const stack of activeComposeStacks()) {
      run([DOCKER_EXECUTABLE, 'compose', '-p', stack.project, 'stop'], stack.cwd)
      resources.composeStacks.push(stackKey(stack))
    }
    const sync = Bun.which('sync')
    if (!sync) throw new Error('sync is unavailable')
    run([sync])
    return resources
  } catch (error) {
    await restoreMachineSleepResources(resources)
    throw error
  }
}
