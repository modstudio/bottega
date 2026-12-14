import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../shared/brand.ts'

// These run the real binary entry on a migrated writable scratch store, so the order of store
// open and runtime registration is what they prove; a fake database cannot see it.
const ANSWERED = '01990000-0000-7000-8000-0000000000c1'
const UNANSWERED = '01990000-0000-7000-8000-0000000000c3'
const root = mkdtempSync(join(tmpdir(), 'override-e2e-'))
const databasePath = join(root, 'db', 'orchestrator.db')
const repo = join(import.meta.dir, '..')

function env(overrides: Record<string, string> = {}): Record<string, string> {
  const base = { ...process.env } as Record<string, string>
  delete base.BOTTEGA_RECORD_API_URL
  return {
    ...base,
    BOTTEGA_CONFIG_HOME: join(root, 'cfg'),
    BOTTEGA_STATE_HOME: join(root, 'state'),
    BOTTEGA_ORCHESTRATOR_DB: databasePath,
    ...overrides,
  }
}

async function spawn(command: string[], overrides: Record<string, string> = {}) {
  const proc = Bun.spawn(command, {
    cwd: repo,
    env: env(overrides),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { exitCode: await proc.exited, output: stdout + stderr }
}

const run = (code: string) => spawn(['bun', '--no-env-file', '-e', code])

/** Runs the real binary entry with these arguments. */
const binary = (args: string[], overrides: Record<string, string> = {}) =>
  spawn(['bun', '--no-env-file', `cli/${PLATFORM_SLUG}.ts`, ...args], overrides)

beforeAll(async () => {
  mkdirSync(join(root, 'cfg'), { recursive: true })
  mkdirSync(join(root, 'db'), { recursive: true })
  const seeded = await run(`
    import { Database } from 'bun:sqlite'
    import { applyMigrations } from './orchestrator/src/database/migrations.ts'
    const database = new Database(${JSON.stringify(databasePath)}, { create: true })
    applyMigrations(database)
    database.exec('PRAGMA foreign_keys=OFF')
    const insert = database.query(
      "INSERT INTO question (record_id,number,run_record_id,asked_at,question,answered_at,answer,answerer_kind) VALUES (?,?,?,'2026-09-01','Q?',?,?,?)",
    )
    insert.run('${ANSWERED}', 1, '01990000-0000-7000-8000-0000000000c2', '2026-09-01', 'yes', 'operator')
    insert.run('${UNANSWERED}', 2, '01990000-0000-7000-8000-0000000000c2', null, null, null)
    database.close()
  `)
  if (seeded.exitCode !== 0) throw new Error(`scratch store setup failed: ${seeded.output}`)
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

test('a leading bypass override with a reason reads the writable store and runs the verb', async () => {
  const result = await binary([
    '--override',
    'task.possible-duplicate',
    '--reason',
    'the title only resembles another task',
    'override',
    'report',
  ])
  expect(result.output).not.toContain('standard store hooks are not registered')
  expect(result.output).toContain('no refusal has been overridden')
  expect(result.exitCode).toBe(0)
})

test('an ask override reads its ruling from the same store', async () => {
  const flags = ['--override', 'workflow.floor-unmet', '--reason', 'the floor does not apply']
  const answered = await binary([...flags, '--ruling', ANSWERED, 'override', 'report'])
  expect(answered.output).toContain('no refusal has been overridden')
  expect(answered.exitCode).toBe(0)
  const unanswered = await binary([...flags, '--ruling', UNANSWERED, 'override', 'report'])
  expect(unanswered.output).toContain('the question has no answer yet')
  expect(unanswered.output).toContain('refusal-override.ruling-unproven')
  expect(unanswered.exitCode).toBe(1)
})

test('the root command hook applies the same flags on the writable store', async () => {
  const result = await run(
    `const { main } = await import('./orchestrator/src/cli/orch.ts'); process.exitCode = await main(['--override','workflow.floor-unmet','--reason','x','--ruling','${UNANSWERED}','override','report'])`,
  )
  expect(result.output).not.toContain('standard store hooks are not registered')
  expect(result.output).toContain('the question has no answer yet')
})

test('a store that cannot be opened prints a refusal that names the remedy', async () => {
  const result = await binary(
    ['--override', 'task.possible-duplicate', '--reason', 'x', 'override', 'report'],
    { BOTTEGA_ORCHESTRATOR_DB: join(root, 'absent', 'orchestrator.db') },
  )
  expect(result.output).toContain('cleared by:')
  expect(result.output).toContain('unset BOTTEGA_ORCHESTRATOR_DB')
  expect(result.exitCode).toBe(1)
})

test('a stated disposition reaches the recorded row, and an unknown one refuses', async () => {
  const flags = ['--override', 'pull-request.triage-incomplete', '--reason', 'out of proportion']
  const refused = await binary(['--disposition', 'nonsense', ...flags, 'override', 'report'])
  expect(refused.output).toContain('cli.override-disposition-unknown')
  expect(refused.exitCode).not.toBe(0)
  const granted = await binary([
    '--disposition=false-positive',
    '--override',
    'hook.main-checkout-guard',
    '--reason',
    'the checkout is a scratch clone',
    'override',
    'grant',
    '--code',
    'hook.main-checkout-guard',
    '--subject-kind',
    'checkout',
    '--subject-id',
    root,
  ])
  expect(granted.exitCode).toBe(0)
  const row = await run(`
    import { Database } from 'bun:sqlite'
    const database = new Database(${JSON.stringify(databasePath)}, { readonly: true })
    console.log(JSON.stringify(database.query("SELECT type,disposition FROM refusal_override WHERE code='hook.main-checkout-guard'").all()))
  `)
  expect(row.output).toContain('{"type":"bypass","disposition":"false-positive"}')
})

test('a grant judged disproportionate is checked and consumed once', async () => {
  const subject = ['--code', 'hook.main-checkout-guard', '--subject-kind', 'checkout']
  const granted = await binary([
    '--disposition',
    'disproportionate',
    '--override',
    'hook.main-checkout-guard',
    '--reason',
    'the guard is heavy for a scratch clone',
    'override',
    'grant',
    ...subject,
    '--subject-id',
    `${root}/scratch`,
  ])
  expect(granted.exitCode).toBe(0)
  const check = ['override', 'check', ...subject, '--subject-id', `${root}/scratch`]
  expect((await binary(check)).exitCode).toBe(0)
  expect((await binary([...check, '--consume'])).exitCode).toBe(0)
  expect((await binary([...check, '--consume'])).exitCode).toBe(1)
})

test('a check that finds no pass prints the grant form only when it does not consume', async () => {
  const subject = ['--code', 'hook.commit-subject-key', '--subject-kind', 'branch']
  const check = ['override', 'check', ...subject, '--subject-id', 'DEV-1-none']
  const grantForm = `${PLATFORM_SLUG} --override hook.commit-subject-key --reason <why the refusal does not apply> override grant --code hook.commit-subject-key --subject-kind branch --subject-id 'DEV-1-none'`
  const looked = await binary(check)
  expect(looked.exitCode).toBe(1)
  expect(looked.output.trim().split('\n')[1]).toBe(grantForm)
  const consumed = await binary([...check, '--consume'])
  expect(consumed.exitCode).toBe(1)
  expect(consumed.output).not.toContain('override grant')
})
