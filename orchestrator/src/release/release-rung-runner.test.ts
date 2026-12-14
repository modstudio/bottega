import { afterEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { assetPath } from '../../../shared/install-root.ts'
import { bottegaEntryArgv } from '../../../shared/self-spawn.ts'
import { withReleaseLock } from '../project/project-lock.ts'
import { runReleaseRungCommand } from './release-rung-process.ts'
import { killGroup, runReleaseRung } from './release-rung-runner.ts'
import {
  parseReleaseRungStall,
  RELEASE_RUNG_STALLED_EXIT_CODE,
  releaseRungBounds,
} from './release-rung-stall.ts'

const roots: string[] = []
// The runner's idle clock covers /bin/sh -l startup, so a bound below this floor can fire before the command runs.
const STARTUP_SAFE_IDLE_MS = 1_000

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'release-rung-runner-'))
  roots.push(root)
  return root
}

function writeMarkerAwareHostedScript(root: string): void {
  const folder = join(root, 'scripts', 'deploy')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'hosted'), 'BOTTEGA_DEPLOY_PREPARED\n')
}

function runner(
  root: string,
  command: string,
  idleMs: number,
  totalMs: number,
  environment: Record<string, string | undefined> = { ...process.env, HOME: root },
) {
  if (idleMs < STARTUP_SAFE_IDLE_MS)
    throw new Error(`idleMs must be at least STARTUP_SAFE_IDLE_MS (${STARTUP_SAFE_IDLE_MS})`)
  const log = join(root, 'rung.log')
  const child = Bun.spawn(
    [
      ...bottegaEntryArgv('rung-runner'),
      '--command',
      command,
      '--cwd',
      root,
      '--log',
      log,
      '--idle-ms',
      String(idleMs),
      '--total-ms',
      String(totalMs),
    ],
    { env: environment, stdout: 'pipe', stderr: 'pipe' },
  )
  return { child, log }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

/** Wait for a pid file to be written; null when it never appears within the wait. */
async function writtenPid(path: string, timeoutMs = 5_000): Promise<number | null> {
  const deadline = Date.now() + timeoutMs
  while (!Bun.file(path).size && Date.now() < deadline) await Bun.sleep(5)
  return Bun.file(path).size ? Number(readFileSync(path, 'utf8').trim()) : null
}

async function expectGoneWithin(pid: number, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (isAlive(pid) && Date.now() < deadline) await Bun.sleep(10)
  expect(isAlive(pid)).toBe(false)
}

test('silent rung and its grandchild are killed at the idle bound', async () => {
  const root = scratch()
  const grandchild = join(root, 'grandchild.pid')
  const { child, log } = runner(
    root,
    `sleep 30 & echo $! > '${grandchild}'; echo ready; wait`,
    STARTUP_SAFE_IDLE_MS,
    10_000,
  )
  expect(await child.exited).toBe(RELEASE_RUNG_STALLED_EXIT_CODE)
  const stall = parseReleaseRungStall(readFileSync(log, 'utf8'))
  expect(stall).toMatchObject({ bound: 'idle', boundMs: STARTUP_SAFE_IDLE_MS, logPath: log })
  expect(isAlive(Number(readFileSync(grandchild, 'utf8').trim()))).toBe(false)
})

test('steadily printing rung is killed at the total bound', async () => {
  const root = scratch()
  const { child, log } = runner(
    root,
    `while true; do echo steady; sleep 0.02; done`,
    STARTUP_SAFE_IDLE_MS,
    120,
  )
  expect(await child.exited).toBe(RELEASE_RUNG_STALLED_EXIT_CODE)
  expect(parseReleaseRungStall(readFileSync(log, 'utf8'))).toMatchObject({
    bound: 'total',
    boundMs: 120,
  })
})

test('carriage-return progress counts as liveness before a complete line exists', async () => {
  const root = scratch()
  const { child, log } = runner(
    root,
    `for value in 1 2 3 4 5 6 7 8 9 10 11 12 13; do printf "progress %s\\r" "$value"; sleep 0.08; done`,
    STARTUP_SAFE_IDLE_MS,
    3_000,
  )
  const code = await child.exited
  expect({ code, stderr: await new Response(child.stderr).text() }).toMatchObject({ code: 0 })
  expect(parseReleaseRungStall(readFileSync(log, 'utf8'))).toBeNull()
})

test('signaling a group whose processes all exited unreaped does not throw', async () => {
  const exited = Bun.spawn(['/bin/sh', '-c', 'exit 0'], { detached: true, stdout: 'ignore' })
  const blockReapUntil = Date.now() + 200
  while (Date.now() < blockReapUntil) {
    // Hold the event loop so the exited group leader stays an unreaped zombie.
  }
  expect(() => killGroup(exited.pid, 'SIGTERM')).not.toThrow()
  await exited.exited
})

test('normal rung timestamps both streams without logging an unused environment value', async () => {
  const root = scratch()
  const marker = 'marker-value-that-must-not-be-logged'
  const { child, log } = runner(
    root,
    'echo visible; echo token=credential; echo warning >&2',
    STARTUP_SAFE_IDLE_MS,
    2_000,
    {
      ...process.env,
      HOME: root,
      RELEASE_RUNG_SECRET_MARKER: marker,
    },
  )
  expect(await child.exited).toBe(0)
  const output = readFileSync(log, 'utf8')
  expect(output).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \[std(?:out|err)\] /m)
  expect(output).toContain('[stdout] visible')
  expect(output).toContain('[stderr] warning')
  expect(output).not.toContain('credential')
  expect(output).toContain('[withheld:')
  expect(output).not.toContain(marker)
  expect(existsSync(`${log}.pgid`)).toBe(false)
})

test('SIGTERM to the runner kills its command process group', async () => {
  const root = scratch()
  const grandchild = join(root, 'signal-grandchild.pid')
  const { child } = runner(root, `sleep 30 & echo $! > '${grandchild}'; wait`, 5_000, 10_000)
  const grandchildPid = await writtenPid(grandchild)
  child.kill('SIGTERM')
  expect(await child.exited).toBe(143)
  expect(grandchildPid).not.toBeNull()
  await expectGoneWithin(grandchildPid as number)
})

test('parent backstop kills the real runner deploy group and the remedy clears on retry', async () => {
  const root = scratch()
  const grandchild = join(root, 'backstop-grandchild.pid')
  const result = runReleaseRungCommand({
    command: `sleep 30 & echo $! > '${grandchild}'; echo ready; wait`,
    cwd: root,
    project: 'fixture',
    rung: 'production',
    idleMs: 5_000,
    totalMs: 5_000,
    environment: { ...process.env, HOME: root, BOTTEGA_STATE_HOME: root },
    dependencies: {
      parentTimeoutMs: 2_000,
      print: () => undefined,
    },
  })
  expect(result.exitCode).toBe(RELEASE_RUNG_STALLED_EXIT_CODE)
  expect(parseReleaseRungStall(result.output)).toMatchObject({ bound: 'parent', boundMs: 2_000 })
  expect(result.output).toContain('idleSeconds=unmeasured')
  // Under load the runner may not start the deploy inside the parent bound; a deploy that did start must be gone.
  const grandchildPid = await writtenPid(grandchild, 300)
  if (grandchildPid !== null) await expectGoneWithin(grandchildPid)
  const releaseLogs = join(root, 'orchestrator', 'release-logs')
  expect(readdirSync(releaseLogs).some((name) => name.endsWith('.pgid'))).toBe(false)
  expect(result.output).toContain('refusal: release.rung-stalled')
  expect(result.output).toContain(
    `cleared by: ${PLATFORM_SLUG} release run fixture --rung production`,
  )
  const retried = runReleaseRungCommand({
    command: 'echo recovered',
    cwd: root,
    project: 'fixture',
    rung: 'production',
    idleMs: STARTUP_SAFE_IDLE_MS,
    totalMs: 2_000,
    environment: { ...process.env, HOME: root, BOTTEGA_STATE_HOME: root },
    dependencies: { print: () => undefined },
  })
  expect(retried.exitCode).toBe(0)
  expect(retried.output).toContain('recovered')
})

test('creating a new rung log removes logs and sidecars older than 30 days', () => {
  const root = scratch()
  const releaseLogs = join(root, 'orchestrator', 'release-logs')
  mkdirSync(releaseLogs, { recursive: true })
  const oldLog = join(releaseLogs, 'old.log')
  const oldSidecar = `${oldLog}.pgid`
  const recentLog = join(releaseLogs, 'recent.log')
  writeFileSync(oldLog, 'old')
  writeFileSync(oldSidecar, '123')
  writeFileSync(recentLog, 'recent')
  const now = new Date('2026-11-30T20:00:00.000Z')
  const old = new Date(now.getTime() - 31 * 24 * 60 * 60_000)
  utimesSync(oldLog, old, old)
  utimesSync(oldSidecar, old, old)
  utimesSync(recentLog, now, now)

  const result = runReleaseRungCommand({
    command: 'echo fresh',
    cwd: root,
    project: 'fixture',
    rung: 'production',
    environment: { ...process.env, HOME: root, BOTTEGA_STATE_HOME: root },
    dependencies: { now: () => now, print: () => undefined },
  })

  expect(result.exitCode).toBe(0)
  expect(existsSync(oldLog)).toBe(false)
  expect(existsSync(oldSidecar)).toBe(false)
  expect(existsSync(recentLog)).toBe(true)
})

test('runner kills its deploy group when its recorded parent is gone', async () => {
  const root = scratch()
  const log = join(root, 'orphan.log')
  const runnerPidFile = join(root, 'runner.pid')
  const grandchild = join(root, 'orphan-grandchild.pid')
  const argv = [
    ...bottegaEntryArgv('rung-runner'),
    '--command',
    `sleep 30 & echo $! > '${grandchild}'; echo ready; wait`,
    '--cwd',
    root,
    '--log',
    log,
    '--idle-ms',
    '5000',
    '--total-ms',
    '10000',
  ]
  const parent = Bun.spawn(
    [
      '/bin/sh',
      '-c',
      '"$@" & runner=$!; printf "%s\\n" "$runner" > "$RUNNER_PID_FILE"; wait "$runner"',
      'sh',
      ...argv,
    ],
    {
      env: { ...process.env, HOME: root, RUNNER_PID_FILE: runnerPidFile },
      stdout: 'ignore',
      stderr: 'pipe',
    },
  )
  const grandchildPid = await writtenPid(grandchild)
  expect(grandchildPid).not.toBeNull()
  const runnerPid = Number(readFileSync(runnerPidFile, 'utf8').trim())
  parent.kill('SIGKILL')
  expect(await parent.exited).not.toBe(0)
  await expectGoneWithin(grandchildPid as number)
  await expectGoneWithin(runnerPid)
  expect(parseReleaseRungStall(readFileSync(log, 'utf8'))).toMatchObject({
    bound: 'parent-gone',
    boundMs: 0,
  })
})

test('release lock remains held while the synchronous rung child runs', () => {
  const root = scratch()
  expect(Bun.spawnSync(['git', 'init', '-q', root]).exitCode).toBe(0)
  const fixture = assetPath('orchestrator', 'src', 'release', 'release-rung-lock-probe.fixture.ts')
  const command = `${Bun.which('bun')} --no-env-file '${fixture}' '${root}'`
  const result = withReleaseLock(root, { session: 'test', what: 'release rung lock test' }, () =>
    runReleaseRungCommand({
      command,
      cwd: root,
      project: 'fixture',
      rung: 'production',
      idleMs: 5_000,
      totalMs: 10_000,
      environment: { ...process.env, HOME: root, BOTTEGA_STATE_HOME: root },
      dependencies: { print: () => undefined },
    }),
  )
  expect(result.exitCode).toBe(0)
  expect(result.output).toContain('concurrent release refused while rung ran')
})

test('absent rung bounds receive the release defaults', () => {
  expect(releaseRungBounds({})).toEqual({ idleMs: 300_000, totalMs: 1_200_000 })
})

test('installed runner prepares a candidate with a newer local store journal before deploy', async () => {
  const root = scratch()
  writeMarkerAwareHostedScript(root)
  const installedMigrations = join(root, 'installed-record-migrations')
  const candidateMigrations = join(root, 'shared', 'record', 'migrations')
  mkdirSync(join(installedMigrations, '0001_base'), { recursive: true })
  mkdirSync(join(candidateMigrations, '0001_base'), { recursive: true })
  mkdirSync(join(root, 'orchestrator', 'migrations'), { recursive: true })
  writeFileSync(join(installedMigrations, '0001_base', 'migration.sql'), 'SELECT 1;')
  writeFileSync(join(candidateMigrations, '0001_base', 'migration.sql'), 'SELECT 1;')
  writeFileSync(join(root, 'orchestrator', 'migrations', '9999_candidate_only.sql'), 'SELECT 1;')
  const log = join(root, 'rung.log')
  const migrated: string[] = []
  const launched: Array<{
    argv: string[]
    cwd?: string
    marker?: string
    credential?: string
  }> = []
  const exitCode = await runReleaseRung(
    [
      '--command',
      'scripts/deploy/hosted api',
      '--cwd',
      root,
      '--log',
      log,
      '--idle-ms',
      '1000',
      '--total-ms',
      '2000',
    ],
    {
      environment: {
        BOTTEGA_RELEASE_PROJECT: PLATFORM_SLUG,
        BOTTEGA_RELEASE_RUNG: 'hosted-api',
        BOTTEGA_RELEASE_COMMIT: 'candidate-sha',
        BOTTEGA_RECORD_MIGRATE_URL: 'credential-carrier-must-be-scrubbed',
      },
      migration: {
        installedFolder: () => installedMigrations,
        resolveCredential: async () => 'credential-never-printed',
        migrateFolder: async (_credential, _notice, folder) => {
          migrated.push(folder as string)
        },
      },
      spawn: ((argv: string[], options: { cwd?: string; env?: Record<string, string> }) => {
        launched.push({
          argv,
          cwd: options.cwd,
          marker: options.env?.BOTTEGA_DEPLOY_PREPARED,
          credential: options.env?.BOTTEGA_RECORD_MIGRATE_URL,
        })
        return {
          pid: 987_654_321,
          stdout: new Response('').body,
          stderr: new Response('').body,
          exited: Promise.resolve(0),
        } as ReturnType<typeof Bun.spawn>
      }) as typeof Bun.spawn,
    },
  )

  expect(exitCode).toBe(0)
  expect(migrated).toEqual([candidateMigrations])
  expect(launched).toEqual([
    {
      argv: ['/bin/sh', '-lc', 'scripts/deploy/hosted api'],
      cwd: root,
      marker: 'check',
      credential: undefined,
    },
    {
      argv: ['/bin/sh', '-lc', 'scripts/deploy/hosted api'],
      cwd: root,
      marker: '1',
      credential: undefined,
    },
  ])
  expect(readFileSync(log, 'utf8')).not.toContain('credential-never-printed')
})

test('hosted check refusal stops before migration and deploy', async () => {
  const root = scratch()
  writeMarkerAwareHostedScript(root)
  const log = join(root, 'rung.log')
  let migrations = 0
  const markers: Array<string | undefined> = []
  const exitCode = await runReleaseRung(
    [
      '--command',
      'scripts/deploy/hosted api',
      '--cwd',
      root,
      '--log',
      log,
      '--idle-ms',
      '1000',
      '--total-ms',
      '2000',
    ],
    {
      environment: {
        BOTTEGA_RELEASE_PROJECT: PLATFORM_SLUG,
        BOTTEGA_RELEASE_RUNG: 'hosted-api',
        BOTTEGA_RELEASE_COMMIT: 'candidate-sha',
      },
      migration: {
        installedFolder: () => 'installed-migrations',
        hashFolder: () => 'fixture-hash',
        resolveCredential: async () => 'fixture-value',
        migrateFolder: async () => {
          migrations += 1
        },
      },
      spawn: ((_argv: string[], options: { env?: Record<string, string> }) => {
        markers.push(options.env?.BOTTEGA_DEPLOY_PREPARED)
        return {
          pid: 987_654_321,
          stdout: new Response('').body,
          stderr: new Response('preflight refused').body,
          exited: Promise.resolve(1),
        } as ReturnType<typeof Bun.spawn>
      }) as typeof Bun.spawn,
    },
  )

  expect(exitCode).toBe(1)
  expect(markers).toEqual(['check'])
  expect(migrations).toBe(0)
})

test('migration-set override still migrates the candidate folder before deploy', async () => {
  const root = scratch()
  writeMarkerAwareHostedScript(root)
  const installedMigrations = join(root, 'installed-record-migrations')
  const candidateMigrations = join(root, 'shared', 'record', 'migrations')
  mkdirSync(join(installedMigrations, '0001_base'), { recursive: true })
  mkdirSync(join(candidateMigrations, '0002_candidate'), { recursive: true })
  writeFileSync(join(installedMigrations, '0001_base', 'migration.sql'), 'SELECT 1;')
  writeFileSync(join(candidateMigrations, '0002_candidate', 'migration.sql'), 'SELECT 2;')
  const events: string[] = []
  const exitCode = await runReleaseRung(
    [
      '--command',
      'scripts/deploy/hosted api',
      '--cwd',
      root,
      '--log',
      join(root, 'rung.log'),
      '--idle-ms',
      '1000',
      '--total-ms',
      '2000',
    ],
    {
      environment: {
        BOTTEGA_RELEASE_PROJECT: PLATFORM_SLUG,
        BOTTEGA_RELEASE_RUNG: 'hosted-api',
        BOTTEGA_RELEASE_COMMIT: 'candidate-sha',
        BOTTEGA_DEPLOY_PREPARED: '1',
      },
      migration: {
        installedFolder: () => installedMigrations,
        resolveCredential: async () => 'credential-never-printed',
        migrateFolder: async (_credential, _notice, folder) => {
          events.push(`migrate:${folder}`)
        },
      },
      spawn: ((_argv: string[], options: { env?: Record<string, string> }) => {
        events.push(`launch:${options.env?.BOTTEGA_DEPLOY_PREPARED}`)
        return {
          pid: 987_654_321,
          stdout: new Response('').body,
          stderr: new Response('').body,
          exited: Promise.resolve(0),
        } as ReturnType<typeof Bun.spawn>
      }) as typeof Bun.spawn,
    },
  )

  expect(exitCode).toBe(0)
  expect(events).toEqual(['launch:check', `migrate:${candidateMigrations}`, 'launch:1'])
})

test('hosted check and migration share the deploy total bound', async () => {
  const root = scratch()
  writeMarkerAwareHostedScript(root)
  const installedMigrations = join(root, 'installed-record-migrations')
  const candidateMigrations = join(root, 'shared', 'record', 'migrations')
  mkdirSync(join(installedMigrations, '0001_base'), { recursive: true })
  mkdirSync(join(candidateMigrations, '0001_base'), { recursive: true })
  writeFileSync(join(installedMigrations, '0001_base', 'migration.sql'), 'SELECT 1;')
  writeFileSync(join(candidateMigrations, '0001_base', 'migration.sql'), 'SELECT 1;')
  const markers: Array<string | undefined> = []
  const exitCode = await runReleaseRung(
    [
      '--command',
      'scripts/deploy/hosted api',
      '--cwd',
      root,
      '--log',
      join(root, 'rung.log'),
      '--idle-ms',
      '1000',
      '--total-ms',
      '30',
    ],
    {
      environment: {
        BOTTEGA_RELEASE_PROJECT: PLATFORM_SLUG,
        BOTTEGA_RELEASE_RUNG: 'hosted-api',
        BOTTEGA_RELEASE_COMMIT: 'candidate-sha',
      },
      migration: {
        installedFolder: () => installedMigrations,
        resolveCredential: async () => 'credential-never-printed',
        migrateFolder: async () => {
          await Bun.sleep(50)
        },
      },
      spawn: ((_argv: string[], options: { env?: Record<string, string> }) => {
        markers.push(options.env?.BOTTEGA_DEPLOY_PREPARED)
        return {
          pid: 987_654_321,
          stdout: new Response('').body,
          stderr: new Response('').body,
          exited: Promise.resolve(0),
        } as ReturnType<typeof Bun.spawn>
      }) as typeof Bun.spawn,
    },
  )

  expect(exitCode).toBe(RELEASE_RUNG_STALLED_EXIT_CODE)
  expect(markers).toEqual(['check'])
})

test('hosted candidate that predates the prepared marker launches once without migration', async () => {
  const root = scratch()
  const markers: Array<string | undefined> = []
  let migrations = 0
  const log = join(root, 'rung.log')
  const exitCode = await runReleaseRung(
    [
      '--command',
      'scripts/deploy/hosted api',
      '--cwd',
      root,
      '--log',
      log,
      '--idle-ms',
      '1000',
      '--total-ms',
      '2000',
    ],
    {
      environment: {
        BOTTEGA_RELEASE_PROJECT: PLATFORM_SLUG,
        BOTTEGA_RELEASE_RUNG: 'hosted-api',
        BOTTEGA_RELEASE_COMMIT: 'candidate-sha',
        BOTTEGA_DEPLOY_PREPARED: 'stale-caller-value',
      },
      migration: {
        resolveCredential: async () => 'fixture-value',
        migrateFolder: async () => {
          migrations += 1
        },
      },
      spawn: ((_argv: string[], options: { env?: Record<string, string> }) => {
        markers.push(options.env?.BOTTEGA_DEPLOY_PREPARED)
        return {
          pid: 987_654_321,
          stdout: new Response('').body,
          stderr: new Response('').body,
          exited: Promise.resolve(0),
        } as ReturnType<typeof Bun.spawn>
      }) as typeof Bun.spawn,
    },
  )

  expect(exitCode).toBe(0)
  expect(markers).toEqual([undefined])
  expect(migrations).toBe(0)
  expect(readFileSync(log, 'utf8')).toContain(
    'candidate predates BOTTEGA_DEPLOY_PREPARED; launching once',
  )
})

test('existing hosted script that predates the prepared marker launches once without migration', async () => {
  const root = scratch()
  const hostedFolder = join(root, 'scripts', 'deploy')
  mkdirSync(hostedFolder, { recursive: true })
  writeFileSync(
    join(hostedFolder, 'hosted'),
    '#!/usr/bin/env bash\nset -euo pipefail\nfly deploy --config fly.api.toml\n',
  )
  const markers: Array<string | undefined> = []
  let migrations = 0
  const log = join(root, 'rung.log')
  const exitCode = await runReleaseRung(
    [
      '--command',
      'scripts/deploy/hosted api',
      '--cwd',
      root,
      '--log',
      log,
      '--idle-ms',
      '1000',
      '--total-ms',
      '2000',
    ],
    {
      environment: {
        BOTTEGA_RELEASE_PROJECT: PLATFORM_SLUG,
        BOTTEGA_RELEASE_RUNG: 'hosted-api',
        BOTTEGA_RELEASE_COMMIT: 'candidate-sha',
        BOTTEGA_DEPLOY_PREPARED: 'stale-caller-value',
      },
      migration: {
        resolveCredential: async () => 'fixture-value',
        migrateFolder: async () => {
          migrations += 1
        },
      },
      spawn: ((_argv: string[], options: { env?: Record<string, string> }) => {
        markers.push(options.env?.BOTTEGA_DEPLOY_PREPARED)
        return {
          pid: 987_654_321,
          stdout: new Response('').body,
          stderr: new Response('').body,
          exited: Promise.resolve(0),
        } as ReturnType<typeof Bun.spawn>
      }) as typeof Bun.spawn,
    },
  )

  expect(exitCode).toBe(0)
  expect(markers).toEqual([undefined])
  expect(migrations).toBe(0)
  expect(readFileSync(log, 'utf8')).toContain(
    'candidate predates BOTTEGA_DEPLOY_PREPARED; launching once',
  )
})

test('record migration mismatch stops before prepared deploy launch', async () => {
  const root = scratch()
  writeMarkerAwareHostedScript(root)
  const markers: Array<string | undefined> = []
  const log = join(root, 'rung.log')
  const exitCode = await runReleaseRung(
    [
      '--command',
      'scripts/deploy/hosted api',
      '--cwd',
      root,
      '--log',
      log,
      '--idle-ms',
      '1000',
      '--total-ms',
      '2000',
    ],
    {
      environment: {
        BOTTEGA_RELEASE_PROJECT: PLATFORM_SLUG,
        BOTTEGA_RELEASE_RUNG: 'hosted-api',
        BOTTEGA_RELEASE_COMMIT: 'candidate-sha',
      },
      migration: {
        installedFolder: () => 'installed-migrations',
        hashFolder: () => 'fixture-hash',
        resolveCredential: async () => 'fixture-value',
        migrateFolder: async () => {
          throw new Error(
            'record migration confirmation failed: applied 1; shipped 2; resolve the schema mismatch before deploying',
          )
        },
      },
      spawn: ((_argv: string[], options: { env?: Record<string, string> }) => {
        markers.push(options.env?.BOTTEGA_DEPLOY_PREPARED)
        return {
          pid: 987_654_321,
          stdout: new Response('').body,
          stderr: new Response('').body,
          exited: Promise.resolve(0),
        } as ReturnType<typeof Bun.spawn>
      }) as typeof Bun.spawn,
    },
  )

  expect(exitCode).toBe(1)
  expect(markers).toEqual(['check'])
  expect(readFileSync(log, 'utf8')).toContain(
    'record migration confirmation failed: applied 1; shipped 2',
  )
})

test('candidate-only Postgres migration refuses before migration or deploy', () => {
  const root = scratch()
  const installedMigrations = join(root, 'installed-record-migrations')
  const candidateMigrations = join(root, 'shared', 'record', 'migrations')
  mkdirSync(join(installedMigrations, '0001_base'), { recursive: true })
  mkdirSync(join(candidateMigrations, '0001_base'), { recursive: true })
  mkdirSync(join(candidateMigrations, '0002_candidate'), { recursive: true })
  writeFileSync(join(installedMigrations, '0001_base', 'migration.sql'), 'SELECT 1;')
  writeFileSync(join(candidateMigrations, '0001_base', 'migration.sql'), 'SELECT 1;')
  writeFileSync(join(candidateMigrations, '0002_candidate', 'migration.sql'), 'SELECT 2;')
  let launches = 0
  const result = runReleaseRungCommand({
    command: 'scripts/deploy/hosted api',
    cwd: root,
    project: PLATFORM_SLUG,
    rung: 'hosted-api',
    environment: {
      BOTTEGA_RELEASE_PROJECT: PLATFORM_SLUG,
      BOTTEGA_RELEASE_RUNG: 'hosted-api',
      BOTTEGA_RELEASE_COMMIT: 'candidate-sha',
      BOTTEGA_STATE_HOME: root,
    },
    dependencies: {
      print: () => undefined,
      spawn: (() => {
        launches += 1
        throw new Error('deploy must not launch')
      }) as never,
      migration: { installedFolder: () => installedMigrations, pass: () => false },
    },
  })

  expect(result.exitCode).not.toBe(0)
  expect(launches).toBe(0)
  expect(result.output).toContain('refusal: release.migration-set-unreadable')
  expect(result.output).toContain(`cleared by: ${PLATFORM_SLUG} machine update`)
  expect(result.output).toContain(
    `${PLATFORM_SLUG} --override release.migration-set-unreadable --reason <why> release run ${PLATFORM_SLUG} --rung hosted-api --at candidate-sha`,
  )
})

test('throwing migration-set decision follows the ambient pass or coded refusal', () => {
  const passedRoot = scratch()
  let passedEnvironment: Record<string, string | undefined> | undefined
  const passed = runReleaseRungCommand({
    command: 'scripts/deploy/hosted api',
    cwd: passedRoot,
    project: PLATFORM_SLUG,
    rung: 'hosted-api',
    environment: {
      BOTTEGA_RELEASE_PROJECT: PLATFORM_SLUG,
      BOTTEGA_RELEASE_RUNG: 'hosted-api',
      BOTTEGA_RELEASE_COMMIT: 'candidate-sha',
      BOTTEGA_STATE_HOME: passedRoot,
    },
    dependencies: {
      print: () => undefined,
      spawn: ((_argv, options) => {
        passedEnvironment = options?.env as Record<string, string | undefined> | undefined
        return {
          exitCode: 0,
          stdout: Buffer.from(''),
          stderr: Buffer.from(''),
          success: true,
          exitedDueToTimeout: false,
        } as ReturnType<typeof Bun.spawnSync>
      }) as typeof Bun.spawnSync,
      migration: {
        hashFolder: () => {
          throw new Error('unreadable migration set')
        },
        pass: () => true,
      },
    },
  })

  expect(passed.exitCode).toBe(0)
  expect(passedEnvironment?.BOTTEGA_DEPLOY_PREPARED).toBe('1')

  const refusedRoot = scratch()
  let refusedLaunches = 0
  const refused = runReleaseRungCommand({
    command: 'scripts/deploy/hosted api',
    cwd: refusedRoot,
    project: PLATFORM_SLUG,
    rung: 'hosted-api',
    environment: {
      BOTTEGA_RELEASE_PROJECT: PLATFORM_SLUG,
      BOTTEGA_RELEASE_RUNG: 'hosted-api',
      BOTTEGA_RELEASE_COMMIT: 'candidate-sha',
      BOTTEGA_STATE_HOME: refusedRoot,
    },
    dependencies: {
      print: () => undefined,
      spawn: (() => {
        refusedLaunches += 1
        throw new Error('deploy must not launch')
      }) as never,
      migration: {
        hashFolder: () => {
          throw new Error('unreadable migration set')
        },
        pass: () => false,
      },
    },
  })

  expect(refused.exitCode).toBe(1)
  expect(refusedLaunches).toBe(0)
  expect(refused.output).toContain('refusal: release.migration-set-unreadable')
})

test('prepared hosted deploy launches no candidate process that opens the local store', () => {
  const lines = readFileSync(assetPath('scripts', 'deploy', 'hosted'), 'utf8').split('\n')
  const markedPathActive = [true]
  let storeOpeningLaunches = 0
  for (const line of lines) {
    const trimmed = line.trim()
    if (
      markedPathActive.at(-1) !== false &&
      (line.includes('scripts/read-hosted-migrate-url.ts') ||
        line.includes(`"$PROJECT_ROOT/bin/${PLATFORM_SLUG}" record migrate`))
    ) {
      storeOpeningLaunches += 1
    }
    if (trimmed.startsWith('if ')) {
      markedPathActive.push(
        markedPathActive.at(-1) !== false && !trimmed.includes('-z "$deploy_prepared"'),
      )
      continue
    }
    if (trimmed === 'fi') {
      markedPathActive.pop()
      continue
    }
  }
  expect(storeOpeningLaunches).toBe(0)
})

test('hosted deploy validates the prepared marker before credential reads and preflight', () => {
  const source = readFileSync(assetPath('scripts', 'deploy', 'hosted'), 'utf8')
  const validation = source.indexOf('REFUSE: unrecognized BOTTEGA_DEPLOY_PREPARED=$deploy_prepared')
  const credentialRead = source.indexOf('scripts/read-hosted-migrate-url.ts')
  const preflight = source.indexOf('"$SCRIPT_DIR/hosted-preflight" "$@"')

  expect(source).toContain('""|check|1) ;;')
  expect(validation).toBeGreaterThan(-1)
  expect(validation).toBeLessThan(credentialRead)
  expect(validation).toBeLessThan(preflight)
})
