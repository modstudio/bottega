import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { PLATFORM_SLUG } from '../shared/brand.ts'
import { checkCiPartitions } from './check-ci-partitions.ts'
import { CHECK_LEGS, CI_ONLY_JOBS, CI_ONLY_SUITES } from './check-plan.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const postgresServiceContainer = `BOTTEGA_TEST_POSTGRES_CONTAINER: \${{ job.services.postgres.id }}`
const playwrightPackageFiles = [
  'hub/ui/package.json',
  'hub/views/package.json',
  'hub/web/package.json',
] as const
const playwrightBrowserJobs = ['hub-web-smoke', 'hub-ui-stories'] as const
const playwrightBunInstallCommand = 'npm install --global "bun@$(cat .bun-version)"'
const playwrightTrustWorkspaceCommand =
  'git config --system --add safe.directory "$GITHUB_WORKSPACE"'
const releaseSmokeCommand = 'bun scripts/smoke-release.ts'
const migrationCommand = `./bin/${PLATFORM_SLUG} machine migrate`
export const aggregateAllowSkip =
  'ALLOW_SKIP: \'{"checkout-cli-confinement":"runs on pull_request events only; the merge queue skips it"}\''
export const aggregateAcceptance =
  'jq -e --argjson allow "$ALLOW_SKIP" \'all(to_entries[]; .value.result == "success" or (.value.result == "skipped" and (($allow[.key] // "") | length > 0)))\' <<<"$RESULTS"'
const installProofCommand = 'bun run release:install-proof -- "v$(jq -r .version package.json)"'
const checkoutCliConfinementCommands = [
  'bun run --cwd orchestrator check:checkout-cli-confinement',
  'bun run --cwd orchestrator check:checkout-cli-confinement -- --force-source',
] as const
const nightlyJobNames = [
  'checkout-cli-confinement',
  'launchd-templates',
  'migration-compatibility',
  'install-proof',
] as const
export const ORCHESTRATOR_JOB_TIMEOUT_MINUTES = 15
const ciReleaseSmokeCondition =
  "github.event_name == 'pull_request' || github.event_name == 'merge_group' || github.event_name == 'workflow_dispatch'"

export function agreedPlaywrightDependencyPin(
  pins: readonly { file: string; pin: string | undefined }[],
): string {
  for (const { file, pin } of pins) {
    if (!pin) throw new Error(`${file} must pin the playwright devDependency`)
    if (!/^\d+\.\d+\.\d+$/.test(pin)) {
      throw new Error(
        `${file} pins playwright ${pin}; pin the exact version the Playwright image tag carries`,
      )
    }
  }
  const expected = pins[0]!.pin!
  const mismatch = pins.find(({ pin }) => pin !== expected)
  if (mismatch) {
    throw new Error(
      `${mismatch.file} pins playwright ${mismatch.pin}, but ${pins[0]!.file} pins ${expected}; set all three package.json playwright pins to the same version`,
    )
  }
  return expected
}

function playwrightDependencyPin(): string {
  return agreedPlaywrightDependencyPin(
    playwrightPackageFiles.map((file) => {
      const packageJson = JSON.parse(readFileSync(`${root}${file}`, 'utf8')) as {
        devDependencies?: Record<string, string>
      }
      return { file, pin: packageJson.devDependencies?.playwright }
    }),
  )
}

function workflowJobNames(source: string): string[] {
  const jobsStart = source.split('\n').indexOf('jobs:')
  if (jobsStart < 0) throw new Error('CI workflow has no jobs mapping')
  return source
    .split('\n')
    .slice(jobsStart + 1)
    .flatMap((line) => line.match(/^ {2}([a-z][a-z0-9-]*):\s*$/)?.[1] ?? [])
}

function workflowJob(source: string, name: string): string {
  const lines = source.split('\n')
  const start = lines.findIndex((line) => line === `  ${name}:`)
  if (start < 0) throw new Error(`CI workflow has no ${name} job`)
  const end = lines.findIndex(
    (line, index) => index > start && /^ {2}[a-z][a-z0-9-]*:\s*$/.test(line),
  )
  return lines.slice(start, end < 0 ? undefined : end).join('\n')
}

function workflowRunCommands(job: string): string[] {
  const lines = job.split('\n')
  const commands: string[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const run = /^(?<indent>\s*)(?:-\s+)?run:\s*(?<value>.*)$/.exec(lines[index]!)
    if (!run) continue
    const value = run.groups!.value!
    if (value !== '' && !/^[>|]/.test(value)) {
      commands.push(value)
      continue
    }
    const indent = run.groups!.indent!.length
    const block: string[] = []
    while (index + 1 < lines.length) {
      const next = lines[index + 1]!
      const nextIndent = next.match(/^\s*/)?.[0].length ?? 0
      if (next.trim() !== '' && nextIndent <= indent) break
      block.push(next)
      index += 1
    }
    commands.push(block.join('\n'))
  }
  return commands
}

function workflowStepRunning(job: string, command: string): string | undefined {
  const lines = job.split('\n')
  const run = lines.findIndex((line) => {
    const match = /^\s*(?:-\s+)?run:\s*(.*)$/.exec(line)
    return match?.[1] === command
  })
  if (run < 0) return undefined
  const start = lines.findLastIndex((line, index) => index <= run && /^ {6}-\s+/.test(line))
  if (start < 0) return undefined
  const end = lines.findIndex((line, index) => index > start && /^ {6}-\s+/.test(line))
  return lines.slice(start, end < 0 ? undefined : end).join('\n')
}

function checkCiReleaseSmokeJob(source: string): void {
  if (!workflowJobNames(source).includes('release-smoke')) {
    throw new Error(
      `.github/workflows/ci.yml is missing the release-smoke job; add a release-smoke job that runs ${releaseSmokeCommand}`,
    )
  }
  const job = workflowJob(source, 'release-smoke')
  if (!workflowRunCommands(job).includes(releaseSmokeCommand)) {
    throw new Error(
      `.github/workflows/ci.yml release-smoke job is missing the release smoke command; add a step that runs exactly ${releaseSmokeCommand}`,
    )
  }
  const step = workflowStepRunning(job, releaseSmokeCommand)
  if (!step?.includes(`if: ${ciReleaseSmokeCondition}`)) {
    throw new Error(
      `.github/workflows/ci.yml release-smoke command is not gated on pull_request, merge_group or workflow_dispatch; add "if: ${ciReleaseSmokeCondition}" to the step that runs ${releaseSmokeCommand}`,
    )
  }
}

function checkOrchestratorJob(source: string): void {
  const orchestrator = workflowJob(source, 'orchestrator')
  if (
    !new RegExp(`^ {4}timeout-minutes: ${ORCHESTRATOR_JOB_TIMEOUT_MINUTES}$`, 'm').test(
      orchestrator,
    )
  ) {
    throw new Error(
      `orchestrator job must have a ${ORCHESTRATOR_JOB_TIMEOUT_MINUTES} minute timeout`,
    )
  }
}

function checkNoDirectBunTests(source: string): void {
  for (const jobName of workflowJobNames(source)) {
    for (const command of workflowRunCommands(workflowJob(source, jobName))) {
      const direct = /(?:^|\n|&&|\|\||;)\s*(bun\s+test(?:\s+[^\n;&|]*)?)/.exec(command)
      if (!direct) continue
      throw new Error(
        `CI workflow run steps must not invoke bun test directly; route every Bun suite through $SUITE_COMMAND; found ${JSON.stringify(direct[1]!.trim())} in ${jobName}`,
      )
    }
  }
}

function workflowNeeds(job: string, dependency: string): boolean {
  if (new RegExp(`^ {4}needs:\\s*${dependency}\\s*$`, 'm').test(job)) return true
  const inline = job.match(/^ {4}needs:\s*\[([^\]]*)\]\s*$/m)
  if (inline?.[1]?.split(',').some((name) => name.trim() === dependency)) return true
  return new RegExp(`^ {6}-\\s+${dependency}\\s*$`, 'm').test(job)
}

type PlaywrightContainerImage = {
  reference: string
  version: string
  suffix: string
}

function playwrightContainerImage(job: string): PlaywrightContainerImage | undefined {
  const lines = job.split('\n')
  const container = lines.findIndex((line) => /^ {4}container:\s*$/.test(line))
  if (container < 0) return undefined
  for (let index = container + 1; index < lines.length; index += 1) {
    const line = lines[index]!
    const indent = line.match(/^\s*/)?.[0].length ?? 0
    if (line.trim() !== '' && indent <= 4) break
    const image =
      /^ {6}image:\s*(mcr\.microsoft\.com\/playwright:v(\d+\.\d+\.\d+)(-[^\s]+)?)\s*$/.exec(line)
    if (image) return { reference: image[1]!, version: image[2]!, suffix: image[3] ?? '' }
  }
  return undefined
}

function checkPlaywrightBunInstall(job: string, jobName: string): void {
  if (job.includes('oven-sh/setup-bun')) {
    throw new Error(
      `.github/workflows/ci.yml job ${jobName} must not use oven-sh/setup-bun because the Playwright image has no unzip; replace it with an Install Bun step that runs ${playwrightBunInstallCommand}`,
    )
  }
  if (!workflowRunCommands(job).includes(playwrightBunInstallCommand)) {
    throw new Error(
      `.github/workflows/ci.yml job ${jobName} must install Bun from .bun-version; add an Install Bun step that runs ${playwrightBunInstallCommand}`,
    )
  }
}

function checkPlaywrightWorkspaceTrust(job: string, jobName: string): void {
  if (!workflowRunCommands(job).includes(playwrightTrustWorkspaceCommand)) {
    throw new Error(
      `.github/workflows/ci.yml job ${jobName} must trust the workspace because the Playwright container runs as root over a workspace owned by the runner user, so git refuses it, and the repository tooling reads git with global config disabled, so the trust must be system-wide; add a Trust the workspace step that runs ${playwrightTrustWorkspaceCommand}`,
    )
  }
}

function aggregateNeeds(source: string): string[] {
  const job = workflowJob(source, 'ci')
  const inline = job.match(/^ {4}needs:\s*\[([^\]]*)\]\s*$/m)
  if (inline)
    return inline[1]!
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean)
  const lines = job.split('\n')
  const start = lines.findIndex((line) => line === '    needs:')
  if (start < 0) return []
  return lines
    .slice(start + 1)
    .flatMap((line) => line.match(/^ {6}-\s+([a-z][a-z0-9-]*)\s*$/)?.[1] ?? [])
}

/** The shell rendering of a declared suite's argv, for the workflow `run:` line. */
export function suiteRunLine(argv: readonly string[]): string {
  return argv
    .map((argument) => (/^[\w./=@-]+$/.test(argument) ? argument : `'${argument}'`))
    .join(' ')
}

/** Pins each declared CI-only suite job: its Python, and the exact command it runs. */
function checkCiOnlySuiteJobs(source: string): void {
  for (const suite of CI_ONLY_SUITES) {
    const job = workflowJob(source, suite.job)
    if (!job.includes('uses: actions/setup-python@v6') || !job.includes("python-version: '3.12'"))
      throw new Error(`the ${suite.job} job must use Python 3.12`)
    const command = `run: ${suiteRunLine(suite.argv)}`
    if (!job.includes(command))
      throw new Error(`the ${suite.job} job must run its declared suite: ${command}`)
  }
}

/** Pins Playwright container versions and forbids runtime browser installation. */
function checkPlaywrightJobs(source: string, jobNames: readonly string[]): void {
  const playwrightPin = playwrightDependencyPin()
  for (const jobName of playwrightBrowserJobs) {
    const job = workflowJob(source, jobName)
    if (!playwrightContainerImage(job)) {
      throw new Error(
        `.github/workflows/ci.yml job ${jobName} must run in the pinned Playwright image; add container: image: mcr.microsoft.com/playwright:v${playwrightPin}-noble`,
      )
    }
    checkPlaywrightWorkspaceTrust(job, jobName)
    checkPlaywrightBunInstall(job, jobName)
  }
  for (const jobName of jobNames) {
    const job = workflowJob(source, jobName)
    const image = playwrightContainerImage(job)
    if (image && image.version !== playwrightPin) {
      throw new Error(
        `.github/workflows/ci.yml job ${jobName} uses Playwright image ${image.reference}; set the image tag to v${playwrightPin}${image.suffix}`,
      )
    }
    for (const command of workflowRunCommands(job)) {
      if (/\bplaywright\s+install\b/.test(command)) {
        throw new Error(
          `.github/workflows/ci.yml job ${jobName} runs "playwright install"; remove that command and run the job in the pinned Playwright image instead`,
        )
      }
    }
  }
}

export function expectedWorkflowJobNames(): string[] {
  return [
    'secrets',
    'static',
    ...CHECK_LEGS.flatMap((leg) => (leg.ciJob === null ? [] : [leg.ciJob])),
    ...CI_ONLY_JOBS,
    'root',
    'ci',
  ].sort()
}

function checkCiCheckoutCliConfinement(source: string): void {
  const checkoutCliConfinement = workflowJob(source, 'checkout-cli-confinement')
  if (!/^ {4}runs-on:\s*ubuntu-24\.04\s*$/m.test(checkoutCliConfinement)) {
    throw new Error('checkout-cli-confinement CI job must run on ubuntu-24.04')
  }
  if (!/^ {4}if:\s*github\.event_name == 'pull_request'\s*$/m.test(checkoutCliConfinement)) {
    throw new Error(
      "checkout-cli-confinement CI job must keep if: github.event_name == 'pull_request'",
    )
  }
  for (const command of checkoutCliConfinementCommands) {
    if (!workflowRunCommands(checkoutCliConfinement).includes(command)) {
      throw new Error(`checkout-cli-confinement job must run ${command}`)
    }
  }
}

export function checkCiWorkflow(source: string): void {
  checkCiReleaseSmokeJob(source)
  checkOrchestratorJob(source)
  const actual = workflowJobNames(source).sort()
  const expected = expectedWorkflowJobNames()
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `CI jobs do not match check plan: expected ${expected.join(', ')}; got ${actual.join(', ')}`,
    )
  }
  const actualNeeds = aggregateNeeds(source).sort()
  const expectedNeeds = expectedWorkflowJobNames().filter((name) => name !== 'ci')
  if (JSON.stringify(actualNeeds) !== JSON.stringify(expectedNeeds)) {
    const missing = expectedNeeds.filter((name) => !actualNeeds.includes(name))
    const unknown = actualNeeds.filter((name) => !expectedNeeds.includes(name))
    throw new Error(
      `CI aggregate needs do not match check plan: missing ${missing.join(', ') || 'none'}; unknown ${unknown.join(', ') || 'none'}`,
    )
  }
  checkCiCheckoutCliConfinement(source)
  for (const jobName of [...actualNeeds, 'ci']) {
    if (/macos/i.test(workflowJob(source, jobName))) {
      throw new Error(
        `CI job ${jobName} targets a macOS runner but the required ci check needs it; move it to .github/workflows/macos-nightly.yml`,
      )
    }
  }
  const aggregate = workflowJob(source, 'ci')
  if (
    !workflowRunCommands(aggregate).includes(aggregateAcceptance) ||
    !aggregate.includes(aggregateAllowSkip)
  ) {
    throw new Error(
      `ci aggregate must accept only success, or a skipped job named with a reason in ALLOW_SKIP: ${aggregateAllowSkip} then ${aggregateAcceptance}`,
    )
  }
  checkPlaywrightJobs(source, actual)
  if (!workflowJob(source, 'hub-ui-stories').includes('bun run --cwd hub/ui storybook:test'))
    throw new Error('hub-ui-stories job must run the hub-ui story-test script')
  if (!workflowJob(source, 'hub-ui-stories').includes('bun run --cwd hub/views storybook:test'))
    throw new Error('hub-ui-stories job must run the hub-views story-test script')
  const hooks = workflowJob(source, 'orchestrator-hooks')
  if (!hooks.includes('uses: actions/setup-python@v6') || !hooks.includes("python-version: '3.12'"))
    throw new Error('orchestrator-hooks job must use Python 3.12')
  if (!hooks.includes('run: $SUITE_COMMAND --only=orchestrator/hooks'))
    throw new Error('orchestrator-hooks job must run its check-plan leg')
  checkCiOnlySuiteJobs(source)
  const postgres = workflowJob(source, 'postgres')
  if (!postgres.includes('image: postgres:18-alpine'))
    throw new Error('postgres job must use Postgres 18')
  if (!postgres.includes('uses: oven-sh/setup-bun@v2')) throw new Error('postgres job must use Bun')
  if (!postgres.includes('run: bun install --silent'))
    throw new Error('postgres job must install the workspace')
  if (!postgres.includes(postgresServiceContainer))
    throw new Error('postgres job must pass its service container to the real-Postgres suite')
  if (!postgres.includes('run: bun run --cwd orchestrator test:postgres --without-live-import'))
    throw new Error('postgres job must run the real-Postgres suite without the live import proof')
  checkNoDirectBunTests(source)
  checkCiPartitions(source)
}

function checkMacosNightlyTriggers(source: string): void {
  const triggers = source.split('\njobs:')[0] ?? source
  if (
    !/^ {2}schedule:\s*$/m.test(triggers) ||
    !/^ {4}- cron:\s*['"][^'"]+['"]\s*$/m.test(triggers)
  ) {
    throw new Error(
      '.github/workflows/macos-nightly.yml must declare a scheduled cron trigger; add on.schedule with a cron entry',
    )
  }
  if (!/^ {2}workflow_dispatch:\s*$/m.test(triggers)) {
    throw new Error(
      '.github/workflows/macos-nightly.yml must allow manual runs; add the workflow_dispatch trigger',
    )
  }
}

function checkMacosNightlyJob(source: string, jobName: (typeof nightlyJobNames)[number]): void {
  if (!workflowJobNames(source).includes(jobName)) {
    throw new Error(
      `.github/workflows/macos-nightly.yml is missing the ${jobName} job; add the ${jobName} macOS proof`,
    )
  }
  const job = workflowJob(source, jobName)
  if (!/^ {4}runs-on:\s*macos-15\s*$/m.test(job)) {
    throw new Error(`${jobName} job must run on macos-15`)
  }
  if (/^ {4}needs:/m.test(job)) {
    throw new Error(
      `${jobName} nightly job must run independently; remove its job-level needs declaration`,
    )
  }
  if (/^ {4}if:/m.test(job)) {
    throw new Error(
      `${jobName} nightly job must run on every nightly and manual invocation; remove its job-level if condition`,
    )
  }
}

function checkNightlyMigrationCompatibility(source: string): void {
  const compatibility = workflowJob(source, 'migration-compatibility')
  if (!workflowRunCommands(compatibility).includes(migrationCommand)) {
    throw new Error(`migration-compatibility job must run ${migrationCommand}`)
  }
  if (!compatibility.includes('select sqlite_version() version')) {
    throw new Error('migration-compatibility job must print the SQLite version Bun links')
  }
}

function checkNightlyInstallProof(source: string): void {
  const installProof = workflowJob(source, 'install-proof')
  if (!/^ {4}timeout-minutes:\s*30\s*$/m.test(installProof)) {
    throw new Error('install-proof job must have a 30 minute timeout')
  }
  if (!workflowRunCommands(installProof).includes('bun install --frozen-lockfile')) {
    throw new Error('install-proof job must install frozen dependencies')
  }
  if (!workflowRunCommands(installProof).includes(installProofCommand)) {
    throw new Error(`install-proof job must run ${installProofCommand}`)
  }
}

function checkNightlyCheckoutConfinement(source: string): void {
  const confinement = workflowJob(source, 'checkout-cli-confinement')
  for (const command of checkoutCliConfinementCommands) {
    if (!workflowRunCommands(confinement).includes(command)) {
      throw new Error(`checkout-cli-confinement job must run ${command}`)
    }
  }
}

function checkNightlyLaunchdTemplates(source: string): void {
  const launchdTemplates = workflowJob(source, 'launchd-templates')
  const command = 'bun scripts/check-launchd-templates.ts'
  if (!workflowRunCommands(launchdTemplates).includes(command)) {
    throw new Error(`launchd-templates job must run ${command}`)
  }
}

/** Keeps every macOS proof off the required merge path and runnable on a nightly schedule. */
export function checkMacosNightlyWorkflow(source: string): void {
  checkMacosNightlyTriggers(source)
  for (const jobName of nightlyJobNames) checkMacosNightlyJob(source, jobName)
  checkNightlyMigrationCompatibility(source)
  checkNightlyInstallProof(source)
  checkNightlyCheckoutConfinement(source)
  checkNightlyLaunchdTemplates(source)
  checkNoDirectBunTests(source)
}

/** Keeps release creation inside the release publisher; check-bun-versions owns the Bun declaration. */
export function checkReleaseWorkflow(source: string): void {
  if (!workflowJobNames(source).includes('release-smoke')) {
    throw new Error(
      `.github/workflows/release.yml is missing the release-smoke job; add a release-smoke job that runs ${releaseSmokeCommand}`,
    )
  }
  const smoke = workflowJob(source, 'release-smoke')
  if (!workflowRunCommands(smoke).includes(releaseSmokeCommand)) {
    throw new Error(
      `.github/workflows/release.yml release-smoke job is missing the release smoke command; add a step that runs exactly ${releaseSmokeCommand}`,
    )
  }
  const release = workflowJob(source, 'release')
  if (!workflowNeeds(release, 'release-smoke')) {
    throw new Error(
      '.github/workflows/release.yml release job does not need release-smoke; add "needs: release-smoke" to the release job',
    )
  }
  for (const command of workflowRunCommands(release)) {
    const directRelease = /\bgh\s+release\s+(upload|create)\b/.exec(command)
    if (directRelease) {
      throw new Error(
        `release job steps must publish every asset through "bun run release:publish", which writes and verifies SHA256SUMS; found "gh release ${directRelease[1]}"`,
      )
    }
  }
}

if (import.meta.main) {
  checkCiWorkflow(readFileSync(`${root}.github/workflows/ci.yml`, 'utf8'))
  console.log('CI workflow covers every check-plan leg and the root test batch')
  checkMacosNightlyWorkflow(readFileSync(`${root}.github/workflows/macos-nightly.yml`, 'utf8'))
  console.log('macOS nightly workflow check passed')
  checkReleaseWorkflow(readFileSync(`${root}.github/workflows/release.yml`, 'utf8'))
  console.log('release workflow check passed')
}
