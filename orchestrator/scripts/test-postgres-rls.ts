#!/usr/bin/env bun
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FROZEN_STATE_NAMES } from '../../shared/brand.ts'
import {
  RECORD_ACTOR_ROLE,
  RECORD_AUTH_ROLE,
  RECORD_OWNER_ROLE,
  RECORD_PUBLIC_ROLE,
  RECORD_READER_ROLE,
} from '../../shared/record/schema.ts'
import { resolveHubDatabase, resolveOrchestratorDatabase } from '../../shared/state-directory.ts'
import { postgresLegs, postgresPart } from './test-postgres-plan.ts'
import { testPostgresSpawnEnvironment } from './test-postgres-spawn-env.ts'
import {
  busiestDestination,
  parseNetstatTimeWait,
  parseSsTimeWait,
  timeWaitPeakExceeded,
} from './time-wait-guard.ts'

const part = postgresPart(process.argv.slice(2))
const falsify = process.argv.includes('--falsify')
const withoutLiveImport = process.argv.includes('--without-live-import')
const falsifyMode = falsify
  ? 'revoke-project-select'
  : (process.env.BOTTEGA_TEST_POSTGRES_FALSIFY ?? '')
if (part && part !== 'rls' && falsifyMode)
  throw new Error('Postgres falsification requires --part=rls')
const includesLiveImport = part === undefined || part === 'record'
const provisionedContainer = process.env.BOTTEGA_TEST_POSTGRES_CONTAINER
const container = provisionedContainer ?? `dev-445-postgres-${randomUUID().slice(0, 8)}`
const sourceCopies = mkdtempSync(join(tmpdir(), 'dev-429-sources-'))
const stateRoot = mkdtempSync(join(tmpdir(), 'dev-1993-state-'))
const sourceOrchDb = join(sourceCopies, FROZEN_STATE_NAMES.orchestratorDatabase)
const sourceHubDb = join(sourceCopies, FROZEN_STATE_NAMES.hubDatabase)
if (withoutLiveImport && includesLiveImport)
  console.log('copied-live-SQLite import proof omitted: no operator store on the runner')
class EarlyExit {
  readonly code: number
  constructor(code: number) {
    this.code = code
  }
}

let currentLeg = 'fixture setup'
type TimeWaitMonitor = { finish(): void }
let timeWaitMonitor: TimeWaitMonitor | null = null

function runLeg(argv: readonly string[]): string {
  return argv.find((argument) => argument.endsWith('.test.ts')) ?? argv.slice(0, 4).join(' ')
}

// A sampler that cannot start leaves the guard informational instead of failing the run.
function spawnSampler(command: string[]): Bun.SyncSubprocess<'pipe', 'pipe'> | { reason: string } {
  try {
    return Bun.spawnSync(command)
  } catch (error) {
    return {
      reason: `${command[0]} could not run: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

function ephemeralPortRange(): { size: number } | { reason: string } {
  if (process.platform === 'darwin') {
    const first = spawnSampler(['sysctl', '-n', 'net.inet.ip.portrange.first'])
    const last = spawnSampler(['sysctl', '-n', 'net.inet.ip.portrange.last'])
    if ('reason' in first) return first
    if ('reason' in last) return last
    if (first.exitCode !== 0 || last.exitCode !== 0) {
      return { reason: 'sysctl could not read the darwin ephemeral port range' }
    }
    const low = Number(first.stdout.toString().trim())
    const high = Number(last.stdout.toString().trim())
    if (!Number.isInteger(low) || !Number.isInteger(high) || high < low) {
      return { reason: 'sysctl returned an invalid darwin ephemeral port range' }
    }
    return { size: high - low + 1 }
  }
  if (process.platform === 'linux') {
    try {
      const [lowText, highText] = readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8')
        .trim()
        .split(/\s+/)
      const low = Number(lowText)
      const high = Number(highText)
      if (!Number.isInteger(low) || !Number.isInteger(high) || high < low) {
        return { reason: 'procfs returned an invalid linux ephemeral port range' }
      }
      return { size: high - low + 1 }
    } catch (error) {
      return {
        reason: `procfs could not read the linux ephemeral port range: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }
  return { reason: `TIME_WAIT sampling is unsupported on ${process.platform}` }
}

function startTimeWaitMonitor(): TimeWaitMonitor {
  const range = ephemeralPortRange()
  let destinationPeak = -1
  let destinationPeakEndpoint: string | undefined
  let destinationPeakLeg = currentLeg
  let totalPeak = -1
  let totalPeakLeg = currentLeg
  let reason = 'reason' in range ? range.reason : null
  const sample = () => {
    if (reason) return
    const command =
      process.platform === 'darwin'
        ? ['/usr/sbin/netstat', '-an', '-p', 'tcp']
        : ['ss', '-tan', 'state', 'time-wait']
    const result = spawnSampler(command)
    if ('reason' in result) {
      reason = result.reason
      return
    }
    if (result.exitCode !== 0) {
      reason = `${command[0]} exited ${result.exitCode}: ${result.stderr.toString().trim()}`
      return
    }
    const parsed =
      process.platform === 'darwin'
        ? parseNetstatTimeWait(result.stdout.toString())
        : parseSsTimeWait(result.stdout.toString())
    if ('reason' in parsed) {
      reason = parsed.reason
      return
    }
    const busiest = busiestDestination(parsed)
    if (busiest.count > destinationPeak) {
      destinationPeak = busiest.count
      destinationPeakEndpoint = busiest.destination
      destinationPeakLeg = currentLeg
    }
    if (parsed.total > totalPeak) {
      totalPeak = parsed.total
      totalPeakLeg = currentLeg
    }
  }
  sample()
  const timer = setInterval(sample, 1_000)
  return {
    finish() {
      clearInterval(timer)
      sample()
      if (reason || destinationPeak < 0 || totalPeak < 0 || 'reason' in range) {
        console.log(
          `TIME_WAIT not measured: ${reason ?? 'no valid sample'}; guard is informational`,
        )
        return
      }
      console.log(
        `peak TIME_WAIT to ${destinationPeakEndpoint ?? 'no destination'}: ${destinationPeak} of ${range.size} (${destinationPeakLeg}); machine total peak ${totalPeak} (${totalPeakLeg})`,
      )
      if (timeWaitPeakExceeded(destinationPeak, range.size)) {
        console.error(
          `TIME_WAIT peak to ${destinationPeakEndpoint ?? 'no destination'} exceeded the allowed fraction during ${destinationPeakLeg}`,
        )
        process.exitCode = 1
      }
    },
  }
}
function copyDatabase(source: string, target: string): void {
  copyFileSync(source, target)
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(`${source}${suffix}`)) copyFileSync(`${source}${suffix}`, `${target}${suffix}`)
  }
}

async function run(argv: string[], env?: Record<string, string>): Promise<number> {
  currentLeg = runLeg(argv)
  const child = Bun.spawn(argv, {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: testPostgresSpawnEnvironment(process.env, stateRoot, env),
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  })
  return child.exited
}

function postgres(source: string, database = 'postgres'): void {
  const result = Bun.spawnSync(
    [
      'docker',
      'exec',
      '-i',
      container,
      'psql',
      '-U',
      'postgres',
      '-d',
      database,
      '-v',
      'ON_ERROR_STOP=1',
    ],
    { stdin: new Blob([source]), stdout: 'inherit', stderr: 'inherit' },
  )
  if (result.exitCode !== 0) throw new Error(`Postgres fixture command exited ${result.exitCode}`)
}

let launched = false
let started = false
let released = false
function release(): void {
  if (released) return
  released = true
  if (started) {
    try {
      if (part !== 'rls')
        postgres(`
        DROP DATABASE IF EXISTS recipient_migration WITH (FORCE);
        DROP DATABASE IF EXISTS hosted_task_id_migration WITH (FORCE);
        DROP DATABASE IF EXISTS doc_revision_migration WITH (FORCE);
        DROP DATABASE IF EXISTS doc_author_migration WITH (FORCE);
        DROP DATABASE IF EXISTS public_role_migration WITH (FORCE);
        DROP DATABASE IF EXISTS board_shared_space_migration WITH (FORCE);
        DROP DATABASE IF EXISTS board_shared_space_invalid_migration WITH (FORCE);
        DROP DATABASE IF EXISTS board_reader_run_migration WITH (FORCE);
        DROP DATABASE IF EXISTS hub_project_identity_migration WITH (FORCE);
        DROP DATABASE IF EXISTS run_task_reference_migration WITH (FORCE);
        DROP DATABASE IF EXISTS run_owner_migration WITH (FORCE);
        DROP DATABASE IF EXISTS config_access_migration WITH (FORCE);
        DROP DATABASE IF EXISTS config_wraps WITH (FORCE);
        DROP DATABASE IF EXISTS workflow_generation_migration WITH (FORCE);
        DROP DATABASE IF EXISTS routing_evidence_migration WITH (FORCE);
        DROP DATABASE IF EXISTS workflow_catalogue WITH (FORCE);
        DROP DATABASE IF EXISTS lens_catalogue WITH (FORCE);
        DROP DATABASE IF EXISTS port_catalogue WITH (FORCE);
        DROP DATABASE IF EXISTS hosted_project_cleanup_migration WITH (FORCE);
        DROP DATABASE IF EXISTS hosted_project_cleanup_collision WITH (FORCE);
        DROP DATABASE IF EXISTS migration_notice WITH (FORCE);
        DROP DATABASE IF EXISTS migration_compatibility WITH (FORCE);
        DROP DATABASE IF EXISTS stranded_runs_migration WITH (FORCE);
        DROP DATABASE IF EXISTS stranded_runs_mismatch WITH (FORCE);
        DROP DATABASE IF EXISTS stranded_runs_reference WITH (FORCE);
        DROP DATABASE IF EXISTS stranded_runs_empty WITH (FORCE);
        DROP DATABASE IF EXISTS stranded_runs_self_reference WITH (FORCE);
      `)
      postgres(`
        REASSIGN OWNED BY ${RECORD_OWNER_ROLE} TO postgres;
        DROP OWNED BY ${RECORD_OWNER_ROLE};
        DROP OWNED BY ${RECORD_ACTOR_ROLE};
        DROP OWNED BY ${RECORD_AUTH_ROLE};
        DROP OWNED BY ${RECORD_PUBLIC_ROLE};
        DROP OWNED BY ${RECORD_READER_ROLE};
        DROP OWNED BY public_probe;
        DROP ROLE IF EXISTS public_probe;
        DROP ROLE IF EXISTS ${RECORD_READER_ROLE};
        DROP ROLE IF EXISTS ${RECORD_ACTOR_ROLE};
        DROP ROLE IF EXISTS ${RECORD_AUTH_ROLE};
        DROP ROLE IF EXISTS ${RECORD_PUBLIC_ROLE};
        DROP ROLE IF EXISTS ${RECORD_OWNER_ROLE};
      `)
    } catch (error) {
      console.error(error)
      process.exitCode ||= 1
    }
  }
  // An interrupted start can still have created the container, so removal does not wait on readiness.
  if (launched)
    Bun.spawnSync(['docker', 'rm', '-f', '-v', container], { stdout: 'ignore', stderr: 'ignore' })
  rmSync(sourceCopies, { recursive: true, force: true })
  rmSync(stateRoot, { recursive: true, force: true })
}

const signalHandlers = {
  SIGINT: () => {
    timeWaitMonitor?.finish()
    release()
    process.exit(130)
  },
  SIGTERM: () => {
    timeWaitMonitor?.finish()
    release()
    process.exit(143)
  },
}
process.on('SIGINT', signalHandlers.SIGINT)
process.on('SIGTERM', signalHandlers.SIGTERM)

try {
  if (!withoutLiveImport && includesLiveImport) {
    copyDatabase(resolveOrchestratorDatabase(process.env), sourceOrchDb)
    copyDatabase(resolveHubDatabase(process.env), sourceHubDb)
  }
  if (!provisionedContainer) {
    launched = true
    // Synchronous so no signal handler runs between the container starting and `started` being set.
    const start = Bun.spawnSync(
      [
        'docker',
        'run',
        '--rm',
        '--name',
        container,
        '-e',
        'POSTGRES_PASSWORD=postgres',
        '-p',
        '127.0.0.1::5432',
        '-d',
        'postgres:18-alpine',
        '-c',
        'max_connections=200',
      ],
      { stdout: 'inherit', stderr: 'inherit' },
    ).exitCode
    if (start !== 0) throw new EarlyExit(start)
  }
  started = true

  let ready = false
  for (let attempt = 0; attempt < 40; attempt++) {
    const probe = Bun.spawnSync(
      ['docker', 'exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'],
      { stdout: 'ignore', stderr: 'ignore' },
    )
    if (probe.exitCode === 0) {
      ready = true
      break
    }
    await Bun.sleep(250)
  }
  if (!ready) throw new Error('disposable Postgres did not become ready')

  const portResult = Bun.spawnSync(['docker', 'port', container, '5432/tcp'], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (portResult.exitCode !== 0) throw new Error(portResult.stderr.toString())
  const port = portResult.stdout.toString().trim().split(':').at(-1)
  if (!port) throw new Error('disposable Postgres published no host port')
  timeWaitMonitor = startTimeWaitMonitor()

  postgres(`
    CREATE ROLE ${RECORD_OWNER_ROLE} LOGIN PASSWORD 'owner-password' NOSUPERUSER NOBYPASSRLS;
    CREATE ROLE ${RECORD_ACTOR_ROLE} LOGIN PASSWORD 'actor-password' NOSUPERUSER NOBYPASSRLS;
    CREATE ROLE ${RECORD_AUTH_ROLE} LOGIN PASSWORD 'auth-password' NOSUPERUSER NOBYPASSRLS;
    CREATE ROLE ${RECORD_PUBLIC_ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS;
    CREATE ROLE ${RECORD_READER_ROLE} LOGIN PASSWORD 'reader-password' NOSUPERUSER NOBYPASSRLS;
    GRANT ${RECORD_PUBLIC_ROLE} TO ${RECORD_ACTOR_ROLE} WITH INHERIT FALSE, SET TRUE;
    CREATE ROLE public_probe LOGIN PASSWORD 'public-password' NOSUPERUSER NOBYPASSRLS;
    GRANT CREATE ON DATABASE postgres TO ${RECORD_OWNER_ROLE};
    ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};
  `)
  if (part !== 'rls') {
    postgres(`
    CREATE DATABASE recipient_migration OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE hosted_task_id_migration OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE hub_project_identity_migration OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE run_task_reference_migration OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE run_owner_migration OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE config_access_migration OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE config_wraps OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE doc_revision_migration OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE doc_author_migration OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE public_role_migration OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE board_shared_space_migration OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE board_shared_space_invalid_migration OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE board_reader_run_migration OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE workflow_generation_migration OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE routing_evidence_migration OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE workflow_catalogue OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE lens_catalogue OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE port_catalogue OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE hosted_project_cleanup_migration OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE hosted_project_cleanup_collision OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE migration_notice OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE migration_compatibility OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE stranded_runs_migration OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE stranded_runs_mismatch OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE stranded_runs_reference OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE stranded_runs_empty OWNER ${RECORD_OWNER_ROLE};
    CREATE DATABASE stranded_runs_self_reference OWNER ${RECORD_OWNER_ROLE};
  `)
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'recipient_migration')
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'hosted_task_id_migration')
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'hub_project_identity_migration')
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'run_task_reference_migration')
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'run_owner_migration')
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'config_access_migration')
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'config_wraps')
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'doc_revision_migration')
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'doc_author_migration')
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'public_role_migration')
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'board_shared_space_migration')
    postgres(
      `ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`,
      'board_shared_space_invalid_migration',
    )
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'board_reader_run_migration')
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'workflow_generation_migration')
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'routing_evidence_migration')
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'workflow_catalogue')
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'lens_catalogue')
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'port_catalogue')
    postgres(
      `ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`,
      'hosted_project_cleanup_migration',
    )
    postgres(
      `ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`,
      'hosted_project_cleanup_collision',
    )
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'migration_notice')
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'migration_compatibility')
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'stranded_runs_migration')
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'stranded_runs_mismatch')
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'stranded_runs_reference')
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'stranded_runs_empty')
    postgres(`ALTER SCHEMA public OWNER TO ${RECORD_OWNER_ROLE};`, 'stranded_runs_self_reference')
  }

  const legs = postgresLegs(
    { port, container, falsifyMode, sourceOrchDb, sourceHubDb },
    { part, withoutLiveImport },
  )
  let catalogueFailure = 0
  for (const { name, argv, env } of legs) {
    const code = await run(argv, env)
    if (name === 'workflowCatalogue' || name === 'lensCatalogue') {
      catalogueFailure ||= code
      continue
    }
    const failure = catalogueFailure || code
    if (failure === 0) continue
    if (name === 'rls' && !part) {
      console.error(
        `hub evidence step (bun run --cwd ../hub test:postgres) skipped: src/postgres/postgres-migrate-rls.test.ts exited ${failure}`,
      )
    }
    throw new EarlyExit(failure)
  }
} catch (error) {
  if (error instanceof EarlyExit) process.exitCode = error.code
  else throw error
} finally {
  timeWaitMonitor?.finish()
  release()
  process.off('SIGINT', signalHandlers.SIGINT)
  process.off('SIGTERM', signalHandlers.SIGTERM)
}
