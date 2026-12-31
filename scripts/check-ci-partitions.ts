import { POSTGRES_PARTS } from '../orchestrator/scripts/test-postgres-plan.ts'
import { CI_INSTALL_TIMEOUT_MS } from './check-install-timeout.ts'
import { STATIC_PARTS } from './check-plan.ts'

type Step = {
  name?: string
  run?: string
  uses?: string
  with?: Record<string, unknown>
  if?: unknown
  'timeout-minutes'?: unknown
}
type Job = {
  if?: unknown
  needs?: unknown
  steps?: Step[]
  strategy?: { 'fail-fast'?: unknown; matrix?: Record<string, unknown> }
}
type Workflow = { env?: Record<string, unknown>; jobs: Record<string, Job> }

const INSTALL_TIMEOUT_MINUTES = CI_INSTALL_TIMEOUT_MS / 60_000
const partArgument = `--part=\${{ matrix.part }}`
const INITIAL_JOB_LIMIT = 20
const WAITING_JOB_CONDITION = `\${{ !cancelled() }}`

function matrixJobCount(name: string, matrix: Record<string, unknown> | undefined): number {
  if (!matrix) return 1
  const [entries, ...others] = Object.values(matrix)
  if (!Array.isArray(entries) || others.length > 0)
    throw new Error(`${name} matrix must be one list, so the jobs CI starts at once can be counted`)
  return entries.length
}

function verifyJobScheduling(jobs: Workflow['jobs']): void {
  let initialJobs = 0
  for (const [name, job] of Object.entries(jobs)) {
    if (job.needs === undefined) {
      initialJobs += matrixJobCount(name, job.strategy?.matrix)
      continue
    }
    if (name === 'ci') continue
    if (job.needs !== 'retrieval') throw new Error(`${name} must use needs: retrieval`)
    // check-ci-workflow.ts pins this job's longer condition.
    if (name !== 'checkout-cli-confinement' && job.if !== WAITING_JOB_CONDITION)
      throw new Error(`${name} must set if: ${WAITING_JOB_CONDITION} to run after retrieval fails`)
  }
  if (initialJobs > INITIAL_JOB_LIMIT)
    throw new Error(
      `CI starts ${initialJobs} jobs at once (limit ${INITIAL_JOB_LIMIT}). Give a short job needs: retrieval and if: ${WAITING_JOB_CONDITION}`,
    )
}

function verifyMatrix(job: Job | undefined, name: string, axis: string, expected: unknown[]): void {
  const matrix = job?.strategy?.matrix
  const values = matrix?.[axis]
  if (
    !matrix ||
    Object.keys(matrix).length !== 1 ||
    !Array.isArray(values) ||
    values.length !== expected.length ||
    !expected.every((value) => values.includes(value))
  ) {
    throw new Error(`${name} matrix must list every ${axis} exactly once: ${expected.join(', ')}`)
  }
}

function verifyMatrixCommand(job: Job | undefined, name: string, command: string): void {
  const matches = job?.steps?.filter((step) => step.run === command) ?? []
  if (job?.if !== undefined || matches.length !== 1 || matches[0]?.if !== undefined)
    throw new Error(`${name} matrix must run exactly one unconditional step: ${command}`)
}

function verifySecretsJob(job: Job | undefined): void {
  const matrix = job?.strategy?.matrix
  const entries = matrix?.include
  if (
    !matrix ||
    Object.keys(matrix).length !== 1 ||
    !Array.isArray(entries) ||
    entries.length !== 2
  )
    throw new Error('secrets matrix must include exactly two entries: snapshots and rest')
  const [snapshots, rest] = entries
  if (
    snapshots?.part !== 'snapshots' ||
    snapshots.paths !== 'shared/record/migrations' ||
    Object.keys(snapshots).length !== 2 ||
    rest?.part !== 'rest' ||
    rest.paths !== `. :(exclude)${snapshots.paths}` ||
    Object.keys(rest).length !== 2
  )
    throw new Error('secrets matrix must scan shared/record/migrations and its exact complement')
  if (job?.strategy?.['fail-fast'] !== false)
    throw new Error('secrets matrix must set fail-fast: false')
  const checkouts = job.steps?.filter((step) => step.uses?.startsWith('actions/checkout@')) ?? []
  if (
    checkouts.length !== 1 ||
    checkouts[0]?.if !== undefined ||
    checkouts[0]?.with?.['fetch-depth'] !== 0
  )
    throw new Error('secrets must check out the full history once, with fetch-depth: 0')
  verifyMatrixCommand(
    job,
    'secrets',
    'docker run --rm -v "$GITHUB_WORKSPACE:/repo" ghcr.io/gitleaks/gitleaks:v8.30.1 ' +
      'git /repo --config /repo/.gitleaks.toml --redact --exit-code 1 --verbose ' +
      `"--log-opts=--full-history --all --diff-filter=tuxdb -- \${{ matrix.paths }}"`,
  )
}

function verifyShardJob(workflow: Workflow, name: 'orchestrator' | 'hub'): void {
  const job = workflow.jobs[name]
  const countVariable = name === 'hub' ? 'BOTTEGA_HUB_SHARD_COUNT' : 'ORCHESTRATOR_SHARD_COUNT'
  const count = Number(workflow.env?.[countVariable])
  const shards = job?.strategy?.matrix?.shard
  if (
    !Array.isArray(shards) ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count !== shards.length
  )
    throw new Error(`${countVariable} must equal the ${name} shard matrix length`)
  verifyMatrix(
    job,
    name,
    'shard',
    Array.from({ length: count }, (_, index) => index + 1),
  )
  if (job?.strategy?.['fail-fast'] !== false)
    throw new Error(`${name} shard matrix must set fail-fast: false`)
  verifyMatrixCommand(
    job,
    name,
    `$SUITE_COMMAND --only=${name} --shard=\${{ matrix.shard }}/${'${'}${countVariable}}`,
  )
}

function verifyInstallTimeouts(jobs: Workflow['jobs']): void {
  const installCommand = /\b(?:bun\s+install|npm\s+install\s+--global|apt-get)\b/
  for (const [name, job] of Object.entries(jobs)) {
    for (const step of job.steps ?? []) {
      if (
        step.run &&
        installCommand.test(step.run) &&
        step['timeout-minutes'] !== INSTALL_TIMEOUT_MINUTES
      )
        throw new Error(
          `${name} install step "${step.name ?? step.run}" must set timeout-minutes: ${INSTALL_TIMEOUT_MINUTES}`,
        )
    }
  }
}

export function checkCiPartitions(source: string): void {
  const workflow = Bun.YAML.parse(source) as Workflow
  verifySecretsJob(workflow.jobs.secrets)
  verifyShardJob(workflow, 'orchestrator')
  verifyShardJob(workflow, 'hub')
  verifyMatrix(workflow.jobs.static, 'static', 'part', Object.keys(STATIC_PARTS))
  verifyMatrixCommand(
    workflow.jobs.static,
    'static',
    `bun run check --omit=machine-only --omit=secrets ${partArgument}`,
  )
  verifyMatrix(workflow.jobs.postgres, 'postgres', 'part', [...POSTGRES_PARTS])
  verifyMatrixCommand(
    workflow.jobs.postgres,
    'postgres',
    `bun run --cwd orchestrator test:postgres --without-live-import ${partArgument}`,
  )
  verifyInstallTimeouts(workflow.jobs)
  verifyJobScheduling(workflow.jobs)
}
