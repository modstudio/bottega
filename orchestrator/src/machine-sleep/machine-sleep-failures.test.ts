import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { concernStateDirectory, STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import { machineSleepFailureWarning, trackMachineSleepFailures } from './machine-sleep-failures.ts'

test('doctor warns starting at three failures, preserves the streak on activity, and ignores providerless machines', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sleep-streak-'))
  const env = { [STATE_HOME_ENV]: root }
  const file = join(concernStateDirectory('orchestrator', env), 'machine-sleep-failures.json')
  const at = '2026-01-01T00:00:00.000Z'
  const failure = (error: string) =>
    trackMachineSleepFailures(
      async () => ({ status: 'kept', failure: true, error }),
      env,
      () => Date.parse(at),
    )
  try {
    await failure('first')
    await failure('second')
    expect(machineSleepFailureWarning('hetzner', env)).toBeNull()
    await failure('latest')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ count: 3, error: 'latest', at })
    expect(machineSleepFailureWarning('hetzner', env)).toContain('3 consecutive failures')
    expect(machineSleepFailureWarning('hetzner', env)).toContain('latest')
    expect(machineSleepFailureWarning(undefined, env)).toBeNull()
    const previous = readFileSync(file, 'utf8')
    await trackMachineSleepFailures(
      async () => ({
        status: 'kept',
        failure: false,
        error: 'activity resumed',
      }),
      env,
    )
    expect(readFileSync(file, 'utf8')).toBe(previous)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
