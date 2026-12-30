// concern: machine sleep quiesce adapter
/** Stops and restores Bottega user services and active project Compose stacks without sudo. */

import { startBoundedSync } from '../../../shared/bounded-process.ts'
import type { CallBudgetName } from '../../../shared/call-budgets.ts'
import { MACHINE_SLEEP_SCHEDULE_LABEL, SYSTEMD_UNITS } from '../../../shared/schedule-policy.ts'
import { DOCKER_EXECUTABLE } from '../resources/docker-executable.ts'
import type { QuiescedResources } from './machine-sleep-executor.ts'

type ComposeStack = { project: string; cwd: string }

type QuiesceCommands = { run: typeof run; which: typeof Bun.which }
const commands: QuiesceCommands = { run, which: Bun.which }

function run(argv: string[], budget: CallBudgetName, cwd?: string): string {
  const result = startBoundedSync(argv, { budget, cwd })
  if (result.exitCode === 0) return result.stdout.toString()
  const detail = `${result.stdout.toString()}${result.stderr.toString()}`.trim()
  throw new Error(`${argv.join(' ')} failed${detail ? `: ${detail}` : ''}`)
}

function stackKey(stack: ComposeStack): string {
  return JSON.stringify(stack)
}

function activeBottegaUnits(systemctl: string, { run }: QuiesceCommands): string[] {
  const sleepUnits = new Set<string>(SYSTEMD_UNITS[MACHINE_SLEEP_SCHEDULE_LABEL])
  const candidates = new Set(
    Object.values(SYSTEMD_UNITS)
      .flat()
      .filter((unit) => unit.endsWith('.service') && !sleepUnits.has(unit)),
  )
  return run(
    [systemctl, '--user', 'list-units', '--type=service', '--state=running', '--no-legend'],
    'process-table',
  )
    .split('\n')
    .map((line) => line.trim().split(/\s+/, 1)[0])
    .filter((unit): unit is string => Boolean(unit && candidates.has(unit)))
}

function activeComposeStacks({ run, which }: QuiesceCommands): ComposeStack[] {
  if (!which(DOCKER_EXECUTABLE)) return []
  const output = run(
    [
      DOCKER_EXECUTABLE,
      'ps',
      '--format',
      '{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.project.working_dir"}}',
    ],
    'process-table',
  )
  const unique = new Map<string, ComposeStack>()
  for (const line of output.trim().split('\n')) {
    if (!line) continue
    const [project, cwd] = line.split('\t')
    if (project && cwd) unique.set(`${project}\0${cwd}`, { project, cwd })
  }
  return [...unique.values()]
}

export async function restoreMachineSleepResources(
  resources: QuiescedResources,
  { run, which }: QuiesceCommands = commands,
): Promise<void> {
  const failures: unknown[] = []
  function attempt(start: () => void): void {
    try {
      start()
    } catch (error) {
      failures.push(error)
    }
  }
  for (const encoded of resources.composeStacks) {
    attempt(() => {
      const stack = JSON.parse(encoded) as ComposeStack
      run(
        [DOCKER_EXECUTABLE, 'compose', '-p', stack.project, 'start'],
        'service-lifecycle',
        stack.cwd,
      )
    })
  }
  for (const unit of resources.userUnits) {
    attempt(() => {
      const systemctl = which('systemctl')
      if (!systemctl) throw new Error(`systemctl is unavailable for ${unit}`)
      run([systemctl, '--user', 'start', unit], 'service-lifecycle')
    })
  }
  if (failures.length) throw new Error(failures.map(String).join('; '))
}

export async function quiesceMachineForSleep(
  ports: QuiesceCommands = commands,
): Promise<QuiescedResources> {
  const { run, which } = ports
  const resources: QuiescedResources = { userUnits: [], composeStacks: [] }
  try {
    const systemctl = which('systemctl')
    if (!systemctl) throw new Error('systemctl is unavailable')
    for (const unit of activeBottegaUnits(systemctl, ports)) {
      resources.userUnits.push(unit)
      run([systemctl, '--user', 'stop', unit], 'service-lifecycle')
    }
    for (const stack of activeComposeStacks(ports)) {
      resources.composeStacks.push(stackKey(stack))
      run(
        [DOCKER_EXECUTABLE, 'compose', '-p', stack.project, 'stop'],
        'service-lifecycle',
        stack.cwd,
      )
    }
    const sync = which('sync')
    if (!sync) throw new Error('sync is unavailable')
    run([sync], 'process-table')
    return resources
  } catch (error) {
    try {
      await restoreMachineSleepResources(resources, ports)
    } catch (restoreError) {
      throw new Error(`${String(error)}; restore failed: ${String(restoreError)}`)
    }
    throw error
  }
}
