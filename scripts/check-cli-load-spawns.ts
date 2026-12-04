#!/usr/bin/env bun
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startBoundedSync } from '../shared/bounded-process.ts'
import { renderRefusal, uncodedRefusal } from '../shared/refusal.ts'
import type { CliLoadSpawn } from './cli-load-spawn-types.ts'

const RESULT_PREFIX = 'CLI_LOAD_SPAWNS='

export const CLI_LOAD_MODULES = [
  {
    path: 'cli/bottega.ts',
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
    uncodedRefusal(
      `CLI entry module loading started ${spawns.length} subprocess(es):\n${details}\n` +
        'invariant: Loading the CLI entry and concern entry modules starts no subprocess.',
      {
        kind: 'edit',
        text: 'move each subprocess-backed lookup behind a memoized first-use accessor, then rerun bun scripts/check-cli-load-spawns.ts',
      },
    ),
  )
}

function loadSpawns(stdout: string): CliLoadSpawn[] {
  const result = stdout.split('\n').find((line) => line.startsWith(RESULT_PREFIX))
  if (!result) throw new Error('CLI load spawn probe produced no result')
  return JSON.parse(result.slice(RESULT_PREFIX.length)) as CliLoadSpawn[]
}

if (import.meta.main) {
  const scratch = mkdtempSync(join(tmpdir(), 'bottega-cli-load-'))
  const result = startBoundedSync(
    [
      process.execPath,
      '--no-env-file',
      '--preload',
      './scripts/cli-load-spawn-preload.ts',
      './scripts/cli-load-spawn-probe.ts',
    ],
    {
      budget: 'self-cli',
      env: {
        ...process.env,
        BOTTEGA_HUB_DB: join(scratch, 'hub.db'),
        BOTTEGA_ORCHESTRATOR_DB: join(scratch, 'orchestrator.db'),
      },
    },
  )
  if (result.exitCode !== 0) {
    throw new Error(`CLI load spawn probe failed: ${result.stderr.trim() || 'no error output'}`)
  }
  const refusal = cliLoadSpawnRefusal(loadSpawns(result.stdout))
  if (refusal) throw new Error(refusal)
  console.log('check-cli-load-spawns: ok')
}
