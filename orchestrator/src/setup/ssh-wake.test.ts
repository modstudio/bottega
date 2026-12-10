import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SetupPlan } from './setup-engine.ts'
import { planSetupActions } from './setup-planner.ts'
import {
  applySshWake,
  parseSshWakeHosts,
  planSshWakeText,
  SSH_WAKE_END,
  SSH_WAKE_START,
} from './ssh-wake.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test('parses configured alias mappings and plans install or removal through setup', () => {
  const hosts = parseSshWakeHosts('hetzner-dev=bottega-linux-1,build=linux-2')
  expect(hosts).toEqual([
    { alias: 'hetzner-dev', machineName: 'bottega-linux-1' },
    { alias: 'build', machineName: 'linux-2' },
  ])
  const plan = (sshWake: SetupPlan['sshWake']) =>
    ({
      facts: { machine: { machineLevel: null, globalUse: 'off' }, repositories: [] },
      proposals: [], registrations: [], questions: [], notices: [], folderSelection: { options: [], defaults: [] }, sshWake,
    }) as unknown as SetupPlan
  expect(planSetupActions(plan({ hosts, residue: false }), {}).map(({ kind }) => kind)).toContain(
    'install-ssh-wake',
  )
  expect(planSetupActions(plan({ hosts: [], residue: true }), {}).map(({ kind }) => kind)).toContain(
    'remove-ssh-wake',
  )
})

test('writes once, rewrites in place, removes when empty, and preserves following text', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bottega-ssh-wake-'))
  roots.push(root)
  const sshDirectory = join(root, '.ssh')
  const config = join(sshDirectory, 'config')
  mkdirSync(sshDirectory)
  const hosts = [{ alias: 'hetzner-dev', machineName: 'linux-1' }]
  expect((await applySshWake(hosts, { HOME: root }, '/checkout/bin/bottega')).status).toBe(
    'applied',
  )
  expect((await applySshWake(hosts, { HOME: root }, '/checkout/bin/bottega')).status).toBe(
    'unchanged',
  )
  const installed = readFileSync(config, 'utf8')
  expect(installed).toBe(
    `${SSH_WAKE_START}\nMatch originalhost hetzner-dev exec "/checkout/bin/bottega machine wake linux-1 --quiet"\nMatch all\n${SSH_WAKE_END}`,
  )

  writeFileSync(config, `${installed}\nHost later\n  User operator\n`)
  await applySshWake([{ alias: 'build', machineName: 'linux-2' }], { HOME: root }, '/checkout/bin/bottega')
  expect(readFileSync(config, 'utf8')).toContain(
    `${SSH_WAKE_START}\nMatch originalhost build exec "/checkout/bin/bottega machine wake linux-2 --quiet"\nMatch all\n${SSH_WAKE_END}\nHost later`,
  )
  await applySshWake([], { HOME: root }, '/checkout/bin/bottega')
  expect(readFileSync(config, 'utf8')).toBe('Host later\n  User operator\n')
})

test('the managed block planner leaves text after the block untouched', () => {
  const existing = `before\n\n${SSH_WAKE_START}\nold\n${SSH_WAKE_END}\nafter\n`
  expect(planSshWakeText(existing, [{ alias: 'dev', machineName: 'linux-1' }], '/bin/bottega')).toBe(
    `before\n\n${SSH_WAKE_START}\nMatch originalhost dev exec "/bin/bottega machine wake linux-1 --quiet"\nMatch all\n${SSH_WAKE_END}\nafter\n`,
  )
})
