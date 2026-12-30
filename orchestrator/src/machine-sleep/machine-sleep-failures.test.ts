import { expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { CONFIG_HOME_ENV } from '../../../shared/config-directory.ts'
import { concernStateDirectory, STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import { machineSleepFailureWarning, trackMachineSleepFailures } from './machine-sleep-failures.ts'

function failureFixture() {
  const root = mkdtempSync(join(tmpdir(), 'sleep-streak-'))
  const env = { [STATE_HOME_ENV]: root, [CONFIG_HOME_ENV]: root }
  writeFileSync(join(root, 'machine.toml'), '[machine.sleep]\nprovider = "hetzner"\n')
  const file = join(concernStateDirectory('orchestrator', env), 'machine-sleep-failures.json')
  const at = '2026-01-01T00:00:00.000Z'
  const failure = (error: string) =>
    trackMachineSleepFailures(
      async () => ({ status: 'kept', failure: true, error }),
      env,
      () => Date.parse(at),
    )
  return { env, file, at, failure, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

test('doctor warns starting at three failures and the tracker preserves the streak on activity', async () => {
  const { env, file, at, failure, cleanup } = failureFixture()
  try {
    await failure('first')
    await failure('second')
    expect(machineSleepFailureWarning(env)).toBeNull()
    await failure('latest')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ count: 3, error: 'latest', at })
    expect(machineSleepFailureWarning(env)).toContain('3 consecutive failures')
    expect(machineSleepFailureWarning(env)).toContain('latest')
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
    cleanup()
  }
})

test('an execution rejection advances the streak and is rethrown unchanged', async () => {
  const { env, file, at, failure, cleanup } = failureFixture()
  const error = new Error('missing provider credential')
  try {
    await failure('previous error')
    await expect(
      trackMachineSleepFailures(
        async () => {
          throw error
        },
        env,
        () => Date.parse(at),
      ),
    ).rejects.toBe(error)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      count: 2,
      error: error.message,
      at,
    })
  } finally {
    cleanup()
  }
})

test('a malformed streak still allows sleep execution and is replaced by the next failure', async () => {
  const { env, file, at, failure, cleanup } = failureFixture()
  const stderr = spyOn(console, 'error').mockImplementation(() => {})
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, 'malformed')
    expect(machineSleepFailureWarning(env)).toContain('could not read')
    expect(await failure('new error')).toEqual({
      status: 'kept',
      failure: true,
      error: 'new error',
    })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ count: 1, error: 'new error', at })
  } finally {
    stderr.mockRestore()
    cleanup()
  }
})

test('streak removal and write failures go to stderr and preserve the sleep result', async () => {
  const { file, failure, cleanup } = failureFixture()
  const stderr = spyOn(console, 'error').mockImplementation(() => {})
  try {
    mkdirSync(file, { recursive: true })
    expect(await failure('sleep failed')).toEqual({
      status: 'kept',
      failure: true,
      error: 'sleep failed',
    })
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('could not remove'))
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('could not write'))
  } finally {
    stderr.mockRestore()
    cleanup()
  }
})
