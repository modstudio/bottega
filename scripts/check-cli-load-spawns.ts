#!/usr/bin/env bun
import childProcess from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startBoundedSync } from '../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../shared/brand.ts'
import { refusal, renderRefusal } from '../shared/refusal.ts'

const RESULT_PREFIX = 'CLI_LOAD_SPAWNS='
const PROBE_ENV = 'BOTTEGA_CLI_LOAD_SPAWN_PROBE'
const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')

type CliLoadSpawn = {
  argv: string[]
  module: string
  origin: string | null
}

declare global {
  var __bottegaCliLoadModule: string | undefined
  var __bottegaCliLoadSpawns: CliLoadSpawn[] | undefined
}

const CLI_LOAD_MODULES = [
  {
    path: `cli/${PLATFORM_SLUG}.ts`,
    reason:
      'the public entry must answer --version without loading a concern or starting a process',
  },
  { path: 'hub/src/cli.ts', reason: 'the hub concern entry is loaded before its command runs' },
  {
    path: 'orchestrator/src/cli/orch.ts',
    reason: 'the orchestrator concern entry is loaded before its command runs',
  },
  {
    path: 'orchestrator/src/database/database-location.ts',
    reason: 'store-using orchestrator commands load database location before their action runs',
  },
  {
    path: 'hub/src/db.ts',
    reason: 'store-using hub commands load the database module before their action runs',
  },
] as const

function commandArguments(command: unknown, args?: unknown): string[] {
  if (Array.isArray(command)) return command.map(String)
  if (command && typeof command === 'object' && 'cmd' in command) {
    const cmd = (command as { cmd?: unknown }).cmd
    if (Array.isArray(cmd)) return cmd.map(String)
  }
  return [String(command), ...(Array.isArray(args) ? args.map(String) : [])]
}

function spawnOrigin(): string | null {
  const stack = new Error().stack?.split('\n').slice(2) ?? []
  return (
    stack
      .find(
        (line) =>
          !line.includes('check-cli-load-spawns.ts') &&
          !line.includes('shared/bounded-process.ts') &&
          !line.includes('node_modules/execa'),
      )
      ?.trim() ?? null
  )
}

function recordSpawn(command: unknown, args?: unknown): void {
  globalThis.__bottegaCliLoadSpawns?.push({
    argv: commandArguments(command, args),
    module: globalThis.__bottegaCliLoadModule ?? '<preload>',
    origin: spawnOrigin(),
  })
}

type SpawnFunction = (...args: unknown[]) => unknown

function installSpawnInterceptors(): void {
  globalThis.__bottegaCliLoadSpawns = []
  const bun = Bun as unknown as Record<'spawn' | 'spawnSync', SpawnFunction>
  const bunSpawn = bun.spawn.bind(Bun)
  const bunSpawnSync = bun.spawnSync.bind(Bun)
  bun.spawn = (...args: unknown[]) => {
    recordSpawn(args[0])
    return bunSpawn(...args)
  }
  bun.spawnSync = (...args: unknown[]) => {
    recordSpawn(args[0])
    return bunSpawnSync(...args)
  }

  for (const name of [
    'spawn',
    'spawnSync',
    'exec',
    'execSync',
    'execFile',
    'execFileSync',
  ] as const) {
    const original = childProcess[name] as unknown as SpawnFunction
    Object.assign(childProcess, {
      [name]: (...args: unknown[]) => {
        recordSpawn(args[0], args[1])
        return original(...args)
      },
    })
  }
}

if (process.env[PROBE_ENV] === '1') installSpawnInterceptors()

/** Decide whether CLI module loading stayed process-free. */
export function cliLoadSpawnRefusal(spawns: readonly CliLoadSpawn[]): string | null {
  if (spawns.length === 0) return null
  const details = spawns
    .map(({ argv, module, origin }) => {
      const caller = origin ? ` (${origin})` : ''
      return `- ${module}: ${JSON.stringify(argv)}${caller}`
    })
    .join('\n')
  return renderRefusal(
    refusal(
      'cli.module-load-subprocess',
      `CLI entry module loading started ${spawns.length} subprocess(es):\n${details}\n` +
        'invariant: Loading the CLI entry and concern entry modules starts no subprocess.',
      {
        kind: 'edit',
        text: 'move each subprocess-backed lookup behind a memoized first-use accessor, then rerun bun scripts/check-cli-load-spawns.ts',
      },
    ),
  )
}

const PROBE_SOURCE = `
const [root, encodedModules] = process.argv.slice(1)
const modules = JSON.parse(encodedModules)
for (const entry of modules) {
  globalThis.__bottegaCliLoadModule = entry.path + ' — ' + entry.reason
  if (entry.path === 'cli/${PLATFORM_SLUG}.ts') {
    process.argv = [process.execPath, entry.path, '--version']
  }
  await import(root + '/' + entry.path)
}
console.log('${RESULT_PREFIX}' + JSON.stringify(globalThis.__bottegaCliLoadSpawns ?? []))
`

function loadSpawns(stdout: string): CliLoadSpawn[] {
  const result = stdout.split('\n').find((line) => line.startsWith(RESULT_PREFIX))
  if (!result) throw new Error('CLI load spawn probe produced no result')
  return JSON.parse(result.slice(RESULT_PREFIX.length)) as CliLoadSpawn[]
}

/** Give one probe its isolated stores and remove them whether the probe passes or throws. */
export function withCliLoadScratch<T>(probe: (scratch: string) => T): T {
  const scratch = mkdtempSync(join(tmpdir(), `${PLATFORM_SLUG}-cli-load-`))
  try {
    return probe(scratch)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  withCliLoadScratch((scratch) => {
    const result = startBoundedSync(
      [
        process.execPath,
        '--no-env-file',
        '--preload',
        './scripts/check-cli-load-spawns.ts',
        '-e',
        PROBE_SOURCE,
        ROOT,
        JSON.stringify(CLI_LOAD_MODULES),
      ],
      {
        budget: 'self-cli',
        env: {
          ...process.env,
          [PROBE_ENV]: '1',
          BOTTEGA_HUB_DB: join(scratch, 'hub.db'),
          BOTTEGA_ORCHESTRATOR_DB: join(scratch, 'orchestrator.db'),
        },
      },
    )
    if (result.exitCode !== 0) {
      throw new Error(
        renderRefusal(
          refusal(
            'cli.module-load-probe-failed',
            `CLI load spawn probe failed: ${result.stderr.trim() || 'no error output'}`,
            {
              kind: 'edit',
              text: 'repair the named module load failure, then rerun bun scripts/check-cli-load-spawns.ts',
            },
          ),
        ),
      )
    }
    const spawnRefusal = cliLoadSpawnRefusal(loadSpawns(result.stdout))
    if (spawnRefusal) throw new Error(spawnRefusal)
    console.log('check-cli-load-spawns: ok')
  })
}
