import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { PLATFORM_SLUG } from '../shared/brand.ts'
import { checkCiPartitions } from './check-ci-partitions.ts'
import {
  aggregateAcceptance,
  aggregateAllowSkip,
  agreedPlaywrightDependencyPin,
  checkCiWorkflow,
  checkMacosNightlyWorkflow,
  checkReleaseWorkflow,
  expectedWorkflowJobNames,
  ORCHESTRATOR_JOB_TIMEOUT_MINUTES,
  suiteRunLine,
} from './check-ci-workflow.ts'
import { CI_ONLY_SUITES } from './check-plan.ts'

const postgresServiceContainer = `BOTTEGA_TEST_POSTGRES_CONTAINER: \${{ job.services.postgres.id }}`
const aggregateAllowSkipValue = aggregateAllowSkip.slice('ALLOW_SKIP: '.length)
const confinementCondition = `if: \${{ !cancelled() && github.event_name == 'pull_request' }}`
const processSuite = CI_ONLY_SUITES[0]!
const playwrightPin = (
  JSON.parse(readFileSync(new URL('../hub/web/package.json', import.meta.url), 'utf8')) as {
    devDependencies: Record<string, string>
  }
).devDependencies.playwright

test('refuses a workflow with a missing or extra job', () => {
  const workflow = readWorkflowFixture()
  expect(() => checkCiWorkflow(workflow)).not.toThrow()
  expect(() => checkCiWorkflow(workflow.replace('  retrieval:', '  unplanned:'))).toThrow(
    'do not match check plan',
  )
})

test('requires every planned job to block the aggregate ci job', () => {
  const workflow = readWorkflowFixture()
  const plannedJobs = expectedWorkflowJobNames().filter((name) => name !== 'ci')
  for (const job of plannedJobs) {
    expect(() =>
      checkCiWorkflow(
        workflow.replace(
          `    needs: [${plannedJobs.join(', ')}]`,
          `    needs: [${plannedJobs.filter((name) => name !== job).join(', ')}]`,
        ),
      ),
    ).toThrow(job)
  }
})

test('pins the orchestrator shard job timeout', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  expect(() => checkCiWorkflow(workflow)).not.toThrow()
  const withoutJobTimeout = workflow.replace(
    `  orchestrator:\n    name: orchestrator (\${{ matrix.shard }}/\${{ strategy.job-total }})\n    runs-on: ubuntu-24.04\n    timeout-minutes: ${ORCHESTRATOR_JOB_TIMEOUT_MINUTES}\n`,
    `  orchestrator:\n    name: orchestrator (\${{ matrix.shard }}/\${{ strategy.job-total }})\n    runs-on: ubuntu-24.04\n`,
  )
  const refusal = `orchestrator job must have a ${ORCHESTRATOR_JOB_TIMEOUT_MINUTES} minute timeout`
  expect(() => checkCiWorkflow(withoutJobTimeout)).toThrow(refusal)
  expect(() =>
    checkCiWorkflow(
      withoutJobTimeout.replace(
        '      - name: Test shard\n',
        `      - name: Test shard\n        timeout-minutes: ${ORCHESTRATOR_JOB_TIMEOUT_MINUTES}\n`,
      ),
    ),
  ).toThrow(refusal)
})

test('refuses a CI step that invokes bun test directly', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  expect(() =>
    checkCiWorkflow(
      workflow.replace(
        '      - name: Test root batch\n',
        '      - name: Direct test\n        run: bun test\n      - name: Test root batch\n',
      ),
    ),
  ).toThrow(
    'CI workflow run steps must not invoke bun test directly; route every Bun suite through $SUITE_COMMAND; found "bun test" in root',
  )
})

test('pins the aggregate acceptance for the skipped pull-request-only job', () => {
  const workflow = readWorkflowFixture()
  expect(() =>
    checkCiWorkflow(
      workflow.replace('.value.result == "skipped" and', '.value.result != "cancelled" and'),
    ),
  ).toThrow('ci aggregate must accept only success, or a skipped job named with a reason')
})

test('refuses an aggregate acceptance with an appended cancelled result', () => {
  expect(() =>
    checkCiWorkflow(
      readWorkflowFixture().replace(
        '| length > 0)))\' <<<"$RESULTS"',
        '| length > 0))) or .value.result == "cancelled")\' <<<"$RESULTS"',
      ),
    ),
  ).toThrow('ci aggregate must accept only success, or a skipped job named with a reason')
})

test('refuses a needed job that targets a macOS runner', () => {
  expect(() =>
    checkCiWorkflow(
      readWorkflowFixture().replace(
        '  secrets:\n    runs-on: ubuntu-latest',
        '  secrets:\n    runs-on: macos-15',
      ),
    ),
  ).toThrow(
    'CI job secrets targets a macOS runner but the required ci check needs it; move it to .github/workflows/macos-nightly.yml',
  )
})

test('refuses a needed job whose matrix lists a macOS runner', () => {
  expect(() =>
    checkCiWorkflow(
      readWorkflowFixture().replace(
        secretsJobFixture(),
        secretsJobFixture()
          .replace('runs-on: ubuntu-latest', `runs-on: \${{ matrix.os }}`)
          .replace('      matrix:', '      matrix:\n        os: [ubuntu-24.04, macos-15]'),
      ),
    ),
  ).toThrow(
    'CI job secrets targets a macOS runner but the required ci check needs it; move it to .github/workflows/macos-nightly.yml',
  )
})

test('pins the Python hook leg', () => {
  const workflow = readWorkflowFixture()
  expect(() =>
    checkCiWorkflow(workflow.replace("python-version: '3.12'", "python-version: '3.11'")),
  ).toThrow('must use Python 3.12')
  expect(() =>
    checkCiWorkflow(
      workflow.replace('run: $SUITE_COMMAND --only=orchestrator/hooks', 'run: python3 -m unittest'),
    ),
  ).toThrow('must run its check-plan leg')
})

test('pins the declared CI-only process suite job', () => {
  const workflow = readWorkflowFixture()
  expect(() =>
    checkCiWorkflow(
      workflow.replace(`run: ${suiteRunLine(processSuite.argv)}`, 'run: python3 -m unittest'),
    ),
  ).toThrow(`the ${processSuite.job} job must run its declared suite`)
})

test('pins the merge-queue release smoke job', () => {
  const workflow = readWorkflowFixture()
  expect(() => checkCiWorkflow(workflow.replace(releaseSmokeJobFixture(), ''))).toThrow(
    'missing the release-smoke job; add a release-smoke job',
  )
  expect(() =>
    checkCiWorkflow(workflow.replace('run: bun scripts/smoke-release.ts', 'run: bun test')),
  ).toThrow('missing the release smoke command; add a step that runs exactly')
  expect(() =>
    checkCiWorkflow(
      workflow.replace(
        "        if: github.event_name == 'pull_request' || github.event_name == 'merge_group' || github.event_name == 'workflow_dispatch'\n        run: bun scripts/smoke-release.ts",
        '        run: bun scripts/smoke-release.ts',
      ),
    ),
  ).toThrow('not gated on pull_request, merge_group or workflow_dispatch; add "if:')
})

test('pins the real-Postgres leg', () => {
  const workflow = readWorkflowFixture()
  expect(() =>
    checkCiWorkflow(workflow.replace('image: postgres:18-alpine', 'image: postgres:17-alpine')),
  ).toThrow('must use Postgres 18')
  expect(() =>
    checkCiWorkflow(workflow.replace('run: bun install --silent', 'run: bun install')),
  ).toThrow('must install the workspace')
  expect(() =>
    checkCiWorkflow(
      workflow.replace(postgresServiceContainer, 'BOTTEGA_TEST_POSTGRES_CONTAINER: postgres'),
    ),
  ).toThrow('must pass its service container')
  expect(() =>
    checkCiWorkflow(
      workflow.replace(
        'run: bun run --cwd orchestrator test:postgres --without-live-import',
        'run: bun run --cwd orchestrator test:postgres',
      ),
    ),
  ).toThrow('postgres matrix must run exactly one unconditional step')
})

test('requires the story job to run the hub-ui story-test script', () => {
  const workflow = readWorkflowFixture()
  expect(() =>
    checkCiWorkflow(
      workflow.replace('      - run: bun run --cwd hub/ui storybook:test', '      - run: bun test'),
    ),
  ).toThrow('must run the hub-ui story-test script')
})

test('requires the story job to run the hub-views story-test script', () => {
  const workflow = readWorkflowFixture()
  expect(() =>
    checkCiWorkflow(
      workflow.replace(
        '      - run: bun run --cwd hub/views storybook:test',
        '      - run: bun test',
      ),
    ),
  ).toThrow('must run the hub-views story-test script')
})

test('refuses a mismatched Playwright image tag', () => {
  expect(() =>
    checkCiWorkflow(
      readWorkflowFixture().replace(
        '    runs-on: ubuntu-latest',
        '    runs-on: ubuntu-latest\n    container:\n      image: mcr.microsoft.com/playwright:v1.63.0-noble',
      ),
    ),
  ).toThrow(`set the image tag to v${playwrightPin}-noble`)
})

test('refuses a suffix-less mismatched Playwright image tag', () => {
  expect(() =>
    checkCiWorkflow(
      readWorkflowFixture().replace(
        `mcr.microsoft.com/playwright:v${playwrightPin}-noble`,
        'mcr.microsoft.com/playwright:v1.60.0',
      ),
    ),
  ).toThrow(`set the image tag to v${playwrightPin}`)
})

test('accepts Playwright container options before the image', () => {
  expect(() =>
    checkCiWorkflow(
      readWorkflowFixture().replace(
        `    container:\n      image: mcr.microsoft.com/playwright:v${playwrightPin}-noble`,
        `    container:\n      options: --ipc=host\n      image: mcr.microsoft.com/playwright:v${playwrightPin}-noble`,
      ),
    ),
  ).not.toThrow()
})

test('requires the web smoke job to run in the pinned Playwright image', () => {
  expect(() =>
    checkCiWorkflow(
      readWorkflowFixture().replace(
        `  hub-web-smoke:\n    container:\n      image: mcr.microsoft.com/playwright:v${playwrightPin}-noble`,
        '  hub-web-smoke:\n    runs-on: ubuntu-latest',
      ),
    ),
  ).toThrow(
    `job hub-web-smoke must run in the pinned Playwright image; add container: image: mcr.microsoft.com/playwright:v${playwrightPin}-noble`,
  )
})

test('requires the story job to run in the pinned Playwright image', () => {
  expect(() =>
    checkCiWorkflow(
      readWorkflowFixture().replace(
        `  hub-ui-stories:\n    container:\n      image: mcr.microsoft.com/playwright:v${playwrightPin}-noble`,
        '  hub-ui-stories:\n    runs-on: ubuntu-latest',
      ),
    ),
  ).toThrow(
    `job hub-ui-stories must run in the pinned Playwright image; add container: image: mcr.microsoft.com/playwright:v${playwrightPin}-noble`,
  )
})

test('validates Playwright dependency pins', () => {
  expect(() =>
    agreedPlaywrightDependencyPin([
      { file: 'hub/ui/package.json', pin: undefined },
      { file: 'hub/views/package.json', pin: '1.64.1' },
      { file: 'hub/web/package.json', pin: '1.64.1' },
    ]),
  ).toThrow('hub/ui/package.json must pin the playwright devDependency')
  expect(() =>
    agreedPlaywrightDependencyPin([
      { file: 'hub/ui/package.json', pin: '^1.64.1' },
      { file: 'hub/views/package.json', pin: '1.64.1' },
      { file: 'hub/web/package.json', pin: '1.64.1' },
    ]),
  ).toThrow(
    'hub/ui/package.json pins playwright ^1.64.1; pin the exact version the Playwright image tag carries',
  )
  expect(() =>
    agreedPlaywrightDependencyPin([
      { file: 'hub/ui/package.json', pin: '1.64.1' },
      { file: 'hub/views/package.json', pin: '1.63.0' },
      { file: 'hub/web/package.json', pin: '1.64.1' },
    ]),
  ).toThrow('set all three package.json playwright pins to the same version')
})

test('refuses a playwright install run command', () => {
  expect(() =>
    checkCiWorkflow(
      readWorkflowFixture().replace(
        '    runs-on: ubuntu-latest',
        '    runs-on: ubuntu-latest\n    steps:\n      - run: bunx playwright install chromium',
      ),
    ),
  ).toThrow('run the job in the pinned Playwright image instead')
})

test('refuses setup-bun in a Playwright browser job', () => {
  expect(() =>
    checkCiWorkflow(
      readWorkflowFixture().replace(
        '      - name: Install Bun\n        timeout-minutes: 3\n        run: npm install --global "bun@$(cat .bun-version)"',
        '      - uses: oven-sh/setup-bun@v2\n        with:\n          bun-version-file: .bun-version',
      ),
    ),
  ).toThrow('job hub-ui-stories must not use oven-sh/setup-bun')
})

test('refuses a literal npm Bun version in a Playwright browser job', () => {
  expect(() =>
    checkCiWorkflow(
      readWorkflowFixture().replace(
        'npm install --global "bun@$(cat .bun-version)"',
        'npm install --global "bun@1.4.4"',
      ),
    ),
  ).toThrow('job hub-ui-stories must install Bun from .bun-version')
})

test('requires Playwright browser jobs to trust the workspace', () => {
  expect(() =>
    checkCiWorkflow(
      readWorkflowFixture().replace(
        '      - name: Trust the workspace\n        run: git config --system --add safe.directory "$GITHUB_WORKSPACE"\n',
        '',
      ),
    ),
  ).toThrow(
    'job hub-ui-stories must trust the workspace because the Playwright container runs as root over a workspace owned by the runner user, so git refuses it',
  )
})

test('accepts the real CI workflow', () => {
  expect(() =>
    checkCiWorkflow(readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')),
  ).not.toThrow()
})

test('accepts the real macOS nightly workflow', () => {
  expect(() => checkMacosNightlyWorkflow(readMacosNightlyWorkflow())).not.toThrow()
})

test('macOS nightly workflow requires its cron schedule', () => {
  expect(() =>
    checkMacosNightlyWorkflow(readMacosNightlyWorkflow().replace("    - cron: '17 7 * * *'\n", '')),
  ).toThrow('must declare a scheduled cron trigger')
})

test('macOS nightly workflow requires manual dispatch', () => {
  expect(() =>
    checkMacosNightlyWorkflow(readMacosNightlyWorkflow().replace('  workflow_dispatch:\n', '')),
  ).toThrow('must allow manual runs; add the workflow_dispatch trigger')
})

test('macOS nightly workflow requires every proof job', () => {
  const workflow = readMacosNightlyWorkflow()
  const start = workflow.indexOf('  install-proof:')
  expect(() => checkMacosNightlyWorkflow(workflow.slice(0, start))).toThrow(
    'is missing the install-proof job; add the install-proof macOS proof',
  )
})

test('macOS nightly workflow requires the launchd templates job', () => {
  const workflow = readMacosNightlyWorkflow()
  const start = workflow.indexOf('  launchd-templates:')
  const end = workflow.indexOf('  migration-compatibility:', start)
  expect(() => checkMacosNightlyWorkflow(workflow.slice(0, start) + workflow.slice(end))).toThrow(
    'is missing the launchd-templates job; add the launchd-templates macOS proof',
  )
})

test('macOS nightly launchd templates job runs its check command', () => {
  expect(() =>
    checkMacosNightlyWorkflow(
      readMacosNightlyWorkflow().replace(
        'run: bun scripts/check-launchd-templates.ts',
        'run: bun scripts/check-launchd-templates.ts --stale-flag',
      ),
    ),
  ).toThrow('launchd-templates job must run bun scripts/check-launchd-templates.ts')
})

test('macOS nightly workflow requires macos-15', () => {
  expect(() =>
    checkMacosNightlyWorkflow(
      readMacosNightlyWorkflow().replace('runs-on: macos-15', 'runs-on: ubuntu-24.04'),
    ),
  ).toThrow('checkout-cli-confinement job must run on macos-15')
})

test('macOS nightly workflow refuses job-level conditions', () => {
  expect(() =>
    checkMacosNightlyWorkflow(
      readMacosNightlyWorkflow().replace(
        '  checkout-cli-confinement:\n',
        "  checkout-cli-confinement:\n    if: github.event_name == 'schedule'\n",
      ),
    ),
  ).toThrow('remove its job-level if condition')
})

test('macOS nightly migration compatibility runs the migrate command', () => {
  expect(() =>
    checkMacosNightlyWorkflow(
      readMacosNightlyWorkflow().replace(
        `run: ./bin/${PLATFORM_SLUG} machine migrate`,
        `run: ./bin/${PLATFORM_SLUG} machine status`,
      ),
    ),
  ).toThrow(`migration-compatibility job must run ./bin/${PLATFORM_SLUG} machine migrate`)
})

test('macOS nightly migration compatibility prints the SQLite version', () => {
  expect(() =>
    checkMacosNightlyWorkflow(
      readMacosNightlyWorkflow().replace('select sqlite_version() version', 'select 1 version'),
    ),
  ).toThrow('migration-compatibility job must print the SQLite version Bun links')
})

test('macOS nightly install proof keeps its timeout', () => {
  expect(() =>
    checkMacosNightlyWorkflow(
      readMacosNightlyWorkflow().replace(
        '  install-proof:\n    runs-on: macos-15\n    timeout-minutes: 30\n',
        '  install-proof:\n    runs-on: macos-15\n',
      ),
    ),
  ).toThrow('install-proof job must have a 30 minute timeout')
})

test('macOS nightly install proof uses the frozen lockfile', () => {
  expect(() =>
    checkMacosNightlyWorkflow(
      readMacosNightlyWorkflow().replace(
        'run: bun install --frozen-lockfile',
        'run: bun install --silent',
      ),
    ),
  ).toThrow('install-proof job must install frozen dependencies')
})

test('macOS nightly install proof runs its proof command', () => {
  expect(() =>
    checkMacosNightlyWorkflow(
      readMacosNightlyWorkflow().replace(
        'run: bun run release:install-proof -- "v$(jq -r .version package.json)"',
        'run: bun run release:install-proof',
      ),
    ),
  ).toThrow('install-proof job must run bun run release:install-proof')
})

test('macOS nightly checkout confinement runs the default proof', () => {
  expect(() =>
    checkMacosNightlyWorkflow(
      readMacosNightlyWorkflow().replace(
        'run: bun run --cwd orchestrator check:checkout-cli-confinement\n',
        'run: bun run --cwd orchestrator check:checkout-cli-confinement --stale-flag\n',
      ),
    ),
  ).toThrow(
    'checkout-cli-confinement job must run bun run --cwd orchestrator check:checkout-cli-confinement',
  )
})

test('macOS nightly checkout confinement runs the source proof', () => {
  expect(() =>
    checkMacosNightlyWorkflow(
      readMacosNightlyWorkflow().replace(
        'run: bun run --cwd orchestrator check:checkout-cli-confinement -- --force-source',
        'run: bun run --cwd orchestrator check:checkout-cli-confinement --stale-flag -- --force-source',
      ),
    ),
  ).toThrow(
    'checkout-cli-confinement job must run bun run --cwd orchestrator check:checkout-cli-confinement -- --force-source',
  )
})

test('macOS nightly workflow refuses a direct bun test step', () => {
  expect(() =>
    checkMacosNightlyWorkflow(
      readMacosNightlyWorkflow().replace(
        '      - name: Prove the release installs\n',
        '      - name: Direct test\n        run: bun test\n      - name: Prove the release installs\n',
      ),
    ),
  ).toThrow('CI workflow run steps must not invoke bun test directly')
})

test('CI checkout confinement pins its default command', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  expect(() =>
    checkCiWorkflow(
      workflow.replace(
        'run: bun run --cwd orchestrator check:checkout-cli-confinement\n',
        'run: bun run --cwd orchestrator check:checkout-cli-confinement --stale-flag\n',
      ),
    ),
  ).toThrow(
    'checkout-cli-confinement job must run bun run --cwd orchestrator check:checkout-cli-confinement',
  )
})

test('CI checkout confinement pins its runner', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  expect(() =>
    checkCiWorkflow(
      workflow.replace(
        `  checkout-cli-confinement:\n    ${confinementCondition}\n    needs: retrieval\n    runs-on: ubuntu-24.04`,
        `  checkout-cli-confinement:\n    ${confinementCondition}\n    needs: retrieval\n    runs-on: macos-15`,
      ),
    ),
  ).toThrow('checkout-cli-confinement CI job must run on ubuntu-24.04')
})

test('CI checkout confinement pins its pull request condition', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  expect(() =>
    checkCiWorkflow(
      workflow.replace(confinementCondition, "if: github.event_name == 'pull_request'"),
    ),
  ).toThrow(`checkout-cli-confinement CI job must keep ${confinementCondition}`)
})

test('accepts the real release workflow', () => {
  expect(() =>
    checkReleaseWorkflow(
      readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'),
    ),
  ).not.toThrow()
})

test('pins the release workflow smoke dependency', () => {
  expect(() =>
    checkReleaseWorkflow(releaseWorkflowFixture().replace(releaseSmokeJobFixture(), '')),
  ).toThrow('missing the release-smoke job; add a release-smoke job')
  expect(() =>
    checkReleaseWorkflow(
      releaseWorkflowFixture().replace('run: bun scripts/smoke-release.ts', 'run: bun test'),
    ),
  ).toThrow('missing the release smoke command; add a step that runs exactly')
  expect(() =>
    checkReleaseWorkflow(releaseWorkflowFixture().replace('    needs: release-smoke\n', '')),
  ).toThrow('does not need release-smoke; add "needs: release-smoke"')
})

test('refuses a release upload outside the release publisher', () => {
  expect(() =>
    checkReleaseWorkflow(releaseWorkflowFixture(undefined, 'gh release upload "$TAG" artifact')),
  ).toThrow('publish every asset through "bun run release:publish"')
})

test('refuses a release upload in a block scalar outside the release publisher', () => {
  expect(() =>
    checkReleaseWorkflow(
      releaseWorkflowFixture(undefined, '|\n          gh release upload "$TAG" artifact'),
    ),
  ).toThrow('publish every asset through "bun run release:publish"')
})

test('refuses release creation outside the release publisher', () => {
  expect(() =>
    checkReleaseWorkflow(releaseWorkflowFixture(undefined, 'gh release create "$TAG"')),
  ).toThrow('found "gh release create"')
})

function releaseWorkflowFixture(
  pin: string | null = 'bun-version-file: .bun-version',
  command?: string,
) {
  return `name: release
on:
  push:
    tags:
      - 'v*'
jobs:
${releaseSmokeJobFixture()}  release:
    needs: release-smoke
    runs-on: macos-15
    steps:
      - uses: oven-sh/setup-bun@v2
        with:
          ${pin ?? 'cache: true'}
${command ? `      - run: ${command}\n` : ''}
`
}

function readWorkflowFixture() {
  return `env:\n  ORCHESTRATOR_SHARD_COUNT: 1\n  BOTTEGA_HUB_SHARD_COUNT: 1\njobs:\n${expectedWorkflowJobNames()
    .map((job) => {
      if (job === 'hub-ui-stories')
        return `  ${job}:\n    container:\n      image: mcr.microsoft.com/playwright:v${playwrightPin}-noble\n    steps:\n      - name: Trust the workspace\n        run: git config --system --add safe.directory "$GITHUB_WORKSPACE"\n      - name: Install Bun\n        timeout-minutes: 3\n        run: npm install --global "bun@$(cat .bun-version)"\n      - run: bun run --cwd hub/ui storybook:test\n      - run: bun run --cwd hub/views storybook:test`
      if (job === 'hub-web-smoke')
        return `  ${job}:\n    container:\n      image: mcr.microsoft.com/playwright:v${playwrightPin}-noble\n    steps:\n      - name: Trust the workspace\n        run: git config --system --add safe.directory "$GITHUB_WORKSPACE"\n      - name: Install Bun\n        timeout-minutes: 3\n        run: npm install --global "bun@$(cat .bun-version)"`
      if (job === 'orchestrator-hooks') return hooksJobFixture()
      if (job === processSuite.job) return processHooksJobFixture()
      if (job === 'secrets') return secretsJobFixture()
      if (job === 'postgres') return postgresJobFixture()
      if (job === 'release-smoke') return releaseSmokeJobFixture().trimEnd()
      if (job === 'orchestrator' || job === 'hub') return shardJobFixture(job)
      if (job === 'static')
        return `  static:
    strategy:
      matrix:
        part: [types, structure, rest]
    steps:
      - run: bun run check --omit=machine-only --omit=secrets --part=\${{ matrix.part }}`
      if (job === 'checkout-cli-confinement') return checkoutCliConfinementJobFixture()
      if (job === 'ci')
        return `  ${job}:\n    needs: [${expectedWorkflowJobNames()
          .filter((name) => name !== 'ci')
          .join(
            ', ',
          )}]\n    steps:\n      - env:\n          ALLOW_SKIP: ${aggregateAllowSkipValue}\n        run: ${aggregateAcceptance}`
      return `  ${job}:\n    runs-on: ubuntu-latest`
    })
    .map((job) =>
      job.replace(
        /^ {2}(cli|hub-data|hub-web|hub-deploy-site|shared|root):\n/,
        `$&    needs: retrieval\n    if: \${{ !cancelled() }}\n`,
      ),
    )
    .join('\n')}\n`
}

function shardJobFixture(job: 'orchestrator' | 'hub') {
  return `  ${job}:
    runs-on: ubuntu-24.04
    timeout-minutes: ${ORCHESTRATOR_JOB_TIMEOUT_MINUTES}
    strategy:
      fail-fast: false
      matrix:
        shard: [1]
    steps:
      - run: $SUITE_COMMAND --only=${job} --shard=\${{ matrix.shard }}/\${${job === 'hub' ? 'BOTTEGA_HUB_SHARD_COUNT' : 'ORCHESTRATOR_SHARD_COUNT'}}`
}

function checkoutCliConfinementJobFixture() {
  return `  checkout-cli-confinement:
    ${confinementCondition}
    needs: retrieval
    runs-on: ubuntu-24.04
    steps:
      - run: bun run --cwd orchestrator check:checkout-cli-confinement
      - run: bun run --cwd orchestrator check:checkout-cli-confinement -- --force-source`
}

function releaseSmokeJobFixture() {
  return `  release-smoke:
    runs-on: ubuntu-latest
    steps:
      - name: Run release smoke
        if: github.event_name == 'pull_request' || github.event_name == 'merge_group' || github.event_name == 'workflow_dispatch'
        run: bun scripts/smoke-release.ts
`
}

function postgresJobFixture() {
  return `  postgres:
    strategy:
      matrix:
        part: [rls, migrations, record]
    services:
      postgres:
        image: postgres:18-alpine
    steps:
      - uses: oven-sh/setup-bun@v2
        with:
          bun-version-file: .bun-version
      - timeout-minutes: 3
        run: bun install --silent
      - env:
          BOTTEGA_TEST_POSTGRES_CONTAINER: \${{ job.services.postgres.id }}
        run: bun run --cwd orchestrator test:postgres --without-live-import --part=\${{ matrix.part }}`
}

function secretsJobFixture() {
  return `  secrets:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        include:
          - part: snapshots
            paths: "shared/record/migrations"
          - part: rest
            paths: ". :(exclude)shared/record/migrations"
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - run: >-
          docker run --rm -v "$GITHUB_WORKSPACE:/repo" ghcr.io/gitleaks/gitleaks:v8.30.1
          git /repo --config /repo/.gitleaks.toml --redact --exit-code 1 --verbose
          "--log-opts=--full-history --all --diff-filter=tuxdb -- \${{ matrix.paths }}"`
}

function hooksJobFixture() {
  return `  orchestrator-hooks:
    steps:
      - uses: actions/setup-python@v6
        with:
          python-version: '3.12'
      - run: $SUITE_COMMAND --only=orchestrator/hooks`
}

function processHooksJobFixture() {
  return `  ${processSuite.job}:
    steps:
      - uses: actions/setup-python@v6
        with:
          python-version: '3.12'
      - run: ${suiteRunLine(processSuite.argv)}`
}

function readMacosNightlyWorkflow() {
  return readFileSync(new URL('../.github/workflows/macos-nightly.yml', import.meta.url), 'utf8')
}

test('refuses an aggregate that accepts a skipped job without naming it with a reason', () => {
  const workflow = readWorkflowFixture()
  const expected = 'ci aggregate must accept only success, or a skipped job named with a reason'
  expect(() =>
    checkCiWorkflow(workflow.replace(' and (($allow[.key] // "") | length > 0)', '')),
  ).toThrow(expected)
  expect(() => checkCiWorkflow(workflow.replace(aggregateAllowSkipValue, `'{}'`))).toThrow(expected)
  expect(() =>
    checkCiWorkflow(
      workflow.replace('{"checkout-cli-confinement":"runs', '{"release-smoke":"runs'),
    ),
  ).toThrow(expected)
  expect(() =>
    checkCiWorkflow(
      workflow.replace(
        '{"checkout-cli-confinement":"runs on pull_request events only; the merge queue skips it"}',
        '{"checkout-cli-confinement":""}',
      ),
    ),
  ).toThrow(expected)
  expect(() => checkCiWorkflow(workflow.replace(/ ALLOW_SKIP: .*\n/, '\n'))).toThrow(expected)
})

const ciWorkflow = () =>
  readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')

test('refuses a twenty-first initial job', () => {
  expect(() =>
    checkCiPartitions(ciWorkflow().replace('  cli:\n    needs: retrieval\n', '  cli:\n')),
  ).toThrow(
    `CI starts 21 jobs at once (limit 20). Give a short job needs: retrieval and if: \${{ !cancelled() }}`,
  )
})

test.each([
  ['a second list', '        shard: [1, 2]\n        browser: [chromium, firefox]\n'],
  ['a computed list', `        shard: \${{ fromJSON(env.SHARDS) }}\n`],
])('refuses to count a first-wave matrix with %s', (_, matrix) => {
  const workflow = ciWorkflow().replace(
    '  hub-web-smoke:\n',
    `  hub-web-smoke:\n    strategy:\n      matrix:\n${matrix}`,
  )
  expect(workflow).not.toBe(ciWorkflow())
  expect(() => checkCiPartitions(workflow)).toThrow('hub-web-smoke matrix must be one list')
})

test('refuses a waiting job without a condition that runs after retrieval fails', () => {
  expect(() =>
    checkCiWorkflow(
      ciWorkflow().replace(
        `  cli:\n    needs: retrieval\n    if: \${{ !cancelled() }}\n`,
        '  cli:\n    needs: retrieval\n',
      ),
    ),
  ).toThrow(`cli must set if: \${{ !cancelled() }} to run after retrieval fails`)
})

test('refuses a waiting job that needs another job', () => {
  expect(() =>
    checkCiWorkflow(
      ciWorkflow().replace('  cli:\n    needs: retrieval\n', '  cli:\n    needs: shared\n'),
    ),
  ).toThrow('cli must use needs: retrieval')
})

test.each([
  ['static', '[types, structure, rest]', '[types, structure, structure]', 'part'],
  ['postgres', '[rls, migrations, record]', '[rls, record]', 'part'],
  ['orchestrator', '[1, 2, 3, 4, 5, 6]', '[1, 2, 3, 4, 5, 5]', 'shard'],
  ['hub', '[1, 2]', '[1, 3]', 'shard'],
])('refuses an incomplete %s matrix', (job, original, broken, axis) => {
  expect(() => checkCiWorkflow(ciWorkflow().replace(original, broken))).toThrow(
    `${job} matrix must list every ${axis} exactly once`,
  )
})

test.each([
  [
    'one entry is missing',
    '          - part: rest\n            paths: ". :(exclude)shared/record/migrations"\n',
    '',
    'secrets matrix must include exactly two entries',
  ],
  [
    'the exclusion leaves a gap',
    ':(exclude)shared/record/migrations',
    ':(exclude)shared/record',
    'secrets matrix must scan shared/record/migrations and its exact complement',
  ],
  [
    'the scan drops --all',
    '--full-history --all --diff-filter=tuxdb',
    '--full-history --diff-filter=tuxdb',
    'secrets matrix must run exactly one unconditional step',
  ],
  [
    'the checkout is shallow',
    '          fetch-depth: 0\n      - name: Scan secrets',
    '          fetch-depth: 1\n      - name: Scan secrets',
    'secrets must check out the full history once',
  ],
  [
    'the job has a condition',
    '  secrets:\n',
    "  secrets:\n    if: github.event_name == 'pull_request'\n",
    'secrets matrix must run exactly one unconditional step',
  ],
])('refuses a secrets matrix when %s', (_description, original, broken, error) => {
  expect(() => checkCiWorkflow(ciWorkflow().replace(original, broken))).toThrow(error)
})

test('refuses a shard environment count that differs from the matrix size', () => {
  expect(() =>
    checkCiWorkflow(
      ciWorkflow().replace('BOTTEGA_HUB_SHARD_COUNT: 2', 'BOTTEGA_HUB_SHARD_COUNT: 3'),
    ),
  ).toThrow('BOTTEGA_HUB_SHARD_COUNT must equal the hub shard matrix length')
})

test.each(['bun install', 'npm install --global', 'sudo apt-get'])(
  'refuses an install step without a three-minute timeout for %s',
  (command) => {
    const workflow = ciWorkflow().replace(
      `        timeout-minutes: 3
        run: ${command}`,
      `        run: ${command}`,
    )
    expect(() => checkCiWorkflow(workflow)).toThrow('must set timeout-minutes: 3')
  },
)

test('refuses a hub test step that drops the shard argument', () => {
  const workflow = ciWorkflow().replace(
    `--only=hub --shard=\${{ matrix.shard }}/\${BOTTEGA_HUB_SHARD_COUNT}`,
    '--only=hub',
  )
  expect(() => checkCiWorkflow(workflow)).toThrow(
    'hub matrix must run exactly one unconditional step',
  )
})

test('refuses a shard matrix that cancels sibling jobs', () => {
  expect(() =>
    checkCiWorkflow(
      ciWorkflow().replace(
        'fail-fast: false\n      matrix:\n        shard:',
        'fail-fast: true\n      matrix:\n        shard:',
      ),
    ),
  ).toThrow('orchestrator shard matrix must set fail-fast: false')
})
