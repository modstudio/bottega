import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnFixtureGitSync, spawnFixtureSync } from '../../test/fixtures/spawn.ts'
import { dir } from '../../test/preload.ts'
import { GATE_FACTS_ENV } from '../gate/gate-facts.ts'
import { checkAttributionMain } from './check-attribution.ts'
import { checkCommand } from './check-commands.ts'

const script = resolve(import.meta.dir, '../../../scripts/check-commit-identity.ts')
const BOUND = [
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'BOTTEGA_GUARDED_GIT_COMMON_DIR',
  GATE_FACTS_ENV,
]
let root = ''
let message = ''
let previous: Record<string, string | undefined> = {}

function commit(email: string, subject: string) {
  const args = ['-c', 'user.name=Pat', '-c', `user.email=${email}`, 'commit', '--allow-empty']
  const result = spawnFixtureGitSync([...args, '-m', subject], { cwd: root })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
}

function stamp(email: string) {
  for (const role of ['AUTHOR', 'COMMITTER']) {
    process.env[`GIT_${role}_NAME`] = 'Pat'
    process.env[`GIT_${role}_EMAIL`] = email
  }
}

async function gate(...mode: string[]) {
  const output: string[] = []
  await checkCommand(['check', 'attribution', '--project', 'identity', ...mode], {
    log: (value) => output.push(value),
    setExitCode: () => {},
    stdinText: async () => '',
    stdinIsTTY: () => true,
    cwd: () => root,
  })
  return output
}

beforeAll(() => {
  root = mkdtempSync(join(dir, 'identity-'))
  spawnFixtureGitSync(['init', '-b', 'main'], { cwd: root })
  commit('pat@studio.local', 'DEV-1 clean')
  commit('test@example.com', 'DEV-1 test identity')
  message = join(root, 'message.txt')
  writeFileSync(message, 'DEV-1 ordinary\n')
})

afterAll(() => rmSync(root, { recursive: true, force: true }))

beforeEach(() => {
  previous = Object.fromEntries(BOUND.map((name) => [name, process.env[name]]))
  const facts = join(root, 'gate-facts.json')
  const project = { recordId: 'identity', name: 'identity', path: root, stack: null }
  writeFileSync(
    facts,
    JSON.stringify({
      formatVersion: 1,
      migrationVersion: 1,
      projects: [{ ...project, canon: false, retiredAt: null, settings: { trunk: 'main' } }],
      docs: [],
    }),
  )
  process.env[GATE_FACTS_ENV] = facts
})

afterEach(() => {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

describe('commit identity refusal', () => {
  test('the worker hook judges identity only in the guarded repository', () => {
    stamp('test@example.com')
    process.env.BOTTEGA_GUARDED_GIT_COMMON_DIR = join(root, '.git')
    expect(checkAttributionMain([message], root)).toBe(1)
    process.env.BOTTEGA_GUARDED_GIT_COMMON_DIR = dir
    expect(checkAttributionMain([message], root)).toBe(0)
    stamp('pat@studio.local')
    process.env.BOTTEGA_GUARDED_GIT_COMMON_DIR = join(root, '.git')
    expect(checkAttributionMain([message], root)).toBe(0)
  })

  test('the gate message check always judges identity', async () => {
    delete process.env.BOTTEGA_GUARDED_GIT_COMMON_DIR
    stamp('test@example.com')
    const refused = await gate('--message', message)
    expect(refused).toHaveLength(2)
    expect(refused[0]).toContain('git config --unset user.name; git config --unset user.email')
    stamp('pat@studio.local')
    expect(await gate('--message', message)).toEqual([])
  })

  test('a range holding a test identity is refused by the gate and the tree script', async () => {
    expect(await gate('--range', 'HEAD~1..HEAD')).toHaveLength(2)
    expect(await gate('--range', 'HEAD~1')).toEqual([])
    const run = (range: string) =>
      spawnFixtureSync(['bun', '--no-env-file', script, range], { cwd: root })
    const refused = run('HEAD')
    expect(refused.exitCode).toBe(1)
    expect(refused.stderr.toString()).toContain('git config --unset user.name')
    expect(run('HEAD~1').exitCode).toBe(0)
  })
})
