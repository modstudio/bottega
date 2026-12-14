import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command, CommanderError } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { SESSION_LIVE_MS } from '../../../shared/session-liveness.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
import { readHeartbeatStartMarkerAgeMs } from '../session/heartbeat-start-marker.ts'
import { readMachineShortName, register } from './session.ts'
import { drainStdout } from './support.ts'

async function runRegisteredCommand(argv: readonly string[]) {
  const stdout: string[] = []
  const originalWrite = process.stdout.write
  const originalExitCode = process.exitCode
  process.exitCode = 0
  process.stdout.write = ((value: unknown, encodingOrCallback?: unknown, callback?: unknown) => {
    stdout.push(String(value))
    const done = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback
    if (typeof done === 'function') done()
    return true
  }) as typeof process.stdout.write
  const program = new Command().enablePositionalOptions().exitOverride().allowExcessArguments(false)
  register(program)
  let code = 0
  try {
    await program.parseAsync(['node', 'orch', ...argv])
  } catch (error) {
    code = error instanceof CommanderError ? 2 : 1
    stdout.push(error instanceof Error ? error.message : String(error))
  } finally {
    await drainStdout()
    process.stdout.write = originalWrite
  }
  code = Number(process.exitCode || code)
  process.exitCode = originalExitCode
  return { code, output: stdout.join('') }
}

test('session adopt maps --cut-off to cut-off consent for a recently seen gone process', async () => {
  const prior = process.env.CLAUDE_CODE_SESSION_ID
  const owner = 'cut-off-owner'
  const actor = 'successor'
  const reason = 'owner terminal disappeared'
  const gonePid = 2_147_483_647
  const lastSeenAt = Date.now() - 1_000
  const root = addRun({ agent: 'codex', job: 'implement', status: 'ok', session: owner })
  db()
    .query('INSERT INTO session_seen(session_id,last_seen,ancestor_chain) VALUES (?,?,?)')
    .run(
      owner,
      new Date(lastSeenAt).toISOString(),
      JSON.stringify([{ pid: gonePid, startTime: 'gone-start' }]),
    )
  process.env.CLAUDE_CODE_SESSION_ID = actor

  try {
    const refused = await runRegisteredCommand(['session', 'adopt', owner, '--reason', reason])
    expect(refused).toMatchObject({ code: 1 })
    expect(refused.output).toContain(
      `wait until ${new Date(lastSeenAt + SESSION_LIVE_MS + 1).toISOString()}`,
    )

    const adopted = await runRegisteredCommand([
      'session',
      'adopt',
      owner,
      '--reason',
      reason,
      '--cut-off',
    ])
    expect(adopted).toMatchObject({ code: 0 })
    expect(db().query('SELECT session_id FROM run WHERE record_id=?').get(root)).toEqual({
      session_id: actor,
    })
    expect(db().query("SELECT reason FROM run_mutation_audit WHERE action='adopt'").get()).toEqual({
      reason: `consent cut-off: ${reason}`,
    })
  } finally {
    if (prior === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
    else process.env.CLAUDE_CODE_SESSION_ID = prior
  }
})

test('session losses requires an explicit transcript selection', async () => {
  const result = await runRegisteredCommand(['session', 'losses', '--json'])
  expect(result.code).toBe(1)
  expect(result.output).toContain('--session <id>')
  expect(result.output).toContain('--all')
})

test('session brief requires exactly one of a session or --all', async () => {
  const neither = await runRegisteredCommand(['session', 'brief'])
  expect(neither).toMatchObject({ code: 1 })
  expect(neither.output).toContain(
    `choose exactly one form: ${PLATFORM_SLUG} session brief <session> or ${PLATFORM_SLUG} session brief --all`,
  )

  const both = await runRegisteredCommand(['session', 'brief', 'session-a', '--all'])
  expect(both).toMatchObject({ code: 1 })
  expect(both.output).toContain(
    `choose exactly one form: ${PLATFORM_SLUG} session brief <session> or ${PLATFORM_SLUG} session brief --all`,
  )
})

test('session heartbeat-start writes the session marker', async () => {
  const prior = process.env.BOTTEGA_STATE_HOME
  const stateHome = mkdtempSync(join(tmpdir(), 'session-heartbeat-start-'))
  process.env.BOTTEGA_STATE_HOME = stateHome
  try {
    const result = await runRegisteredCommand(['session', 'heartbeat-start', 'session-a'])
    expect(result).toMatchObject({ code: 0 })
    expect(result.output).toContain('heartbeat start recorded for session session-a')
    expect(readHeartbeatStartMarkerAgeMs('session-a')).not.toBeNull()
  } finally {
    if (prior === undefined) delete process.env.BOTTEGA_STATE_HOME
    else process.env.BOTTEGA_STATE_HOME = prior
    rmSync(stateHome, { recursive: true, force: true })
  }
})

test('session heartbeat-start refuses with a remedy when the state root is not a directory', async () => {
  const prior = process.env.BOTTEGA_STATE_HOME
  const root = mkdtempSync(join(tmpdir(), 'session-heartbeat-start-refusal-'))
  const stateHome = join(root, 'state')
  writeFileSync(stateHome, 'not a directory')
  process.env.BOTTEGA_STATE_HOME = stateHome
  try {
    const result = await runRegisteredCommand(['session', 'heartbeat-start', 'session-a'])
    expect(result).toMatchObject({ code: 1 })
    expect(result.output).toContain('heartbeat start marker could not be written:')
    expect(result.output).toContain(
      `cleared by: make the state directory writable: ${join(
        stateHome,
        'orchestrator',
        'heartbeat-start-markers',
      )}`,
    )
  } finally {
    if (prior === undefined) delete process.env.BOTTEGA_STATE_HOME
    else process.env.BOTTEGA_STATE_HOME = prior
    rmSync(root, { recursive: true, force: true })
  }
})

async function shortNameFromConfig(machineToml: string | null): Promise<string | null> {
  const config = mkdtempSync(join(tmpdir(), 'session-short-name-'))
  try {
    if (machineToml !== null) writeFileSync(join(config, 'machine.toml'), machineToml)
    return await readMachineShortName({ BOTTEGA_CONFIG_HOME: config })
  } finally {
    rmSync(config, { recursive: true, force: true })
  }
}

test('the Stop line reads the stored machine short name', async () => {
  expect(await shortNameFromConfig('[machine]\nshort_name = "gx10-e5d9"\n')).toBe('gx10-e5d9')
})

test('no machine config gives no short name', async () => {
  expect(await shortNameFromConfig(null)).toBeNull()
})

test('a malformed machine config gives no short name instead of failing the Stop summary', async () => {
  expect(await shortNameFromConfig('[machine\nshort_name = ')).toBeNull()
})
