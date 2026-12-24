import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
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
  const hosts = parseSshWakeHosts(`hetzner-dev=${PLATFORM_SLUG}-linux-1,build=linux-2`)
  expect(hosts).toEqual([
    { alias: 'hetzner-dev', machineName: `${PLATFORM_SLUG}-linux-1` },
    { alias: 'build', machineName: 'linux-2' },
  ])
  const plan = (sshWake: SetupPlan['sshWake']) =>
    ({
      facts: { machine: { machineLevel: null, globalUse: 'off' }, repositories: [] },
      proposals: [],
      registrations: [],
      questions: [],
      notices: [],
      folderSelection: { options: [], defaults: [] },
      sshWake,
    }) as unknown as SetupPlan
  expect(planSetupActions(plan({ hosts, residue: false }), {}).map(({ kind }) => kind)).toContain(
    'install-ssh-wake',
  )
  expect(
    planSetupActions(plan({ hosts: [], residue: true }), {}).map(({ kind }) => kind),
  ).toContain('remove-ssh-wake')
})

test('uses the machine short-name rule for configured wake targets', () => {
  expect(() => parseSshWakeHosts('build=Build_1')).toThrow(
    'short name must be 2-20 characters of [a-z0-9-], starting with a letter',
  )
  expect(() => parseSshWakeHosts('build=2office')).toThrow('short name must be')
  expect(() => parseSshWakeHosts('build=a')).toThrow('short name must be')
})

test('derives a shared wake alias name from its tunnel', () => {
  const tunnels = [{ alias: 'gx10-stopal', name: 'gx10', socksPort: 1081 }]
  expect(parseSshWakeHosts('gx10-stopal=obsolete,build=linux-2', tunnels)).toEqual([
    { alias: 'gx10-stopal', machineName: 'gx10' },
    { alias: 'build', machineName: 'linux-2' },
  ])
  expect(parseSshWakeHosts('gx10-stopal', tunnels)).toEqual([
    { alias: 'gx10-stopal', machineName: 'gx10' },
  ])
})

test('writes once, rewrites in place, removes when empty, and preserves following text', async () => {
  const root = mkdtempSync(join(tmpdir(), `${PLATFORM_SLUG}-ssh-wake-`))
  roots.push(root)
  const sshDirectory = join(root, '.ssh')
  const config = join(sshDirectory, 'config')
  mkdirSync(sshDirectory)
  const hosts = [{ alias: 'hetzner-dev', machineName: 'linux-1' }]
  const platformBin = `/checkout/bin/${PLATFORM_SLUG}`
  expect((await applySshWake(hosts, { HOME: root }, platformBin)).status).toBe('applied')
  expect((await applySshWake(hosts, { HOME: root }, platformBin)).status).toBe('unchanged')
  const installed = readFileSync(config, 'utf8')
  expect(installed).toBe(
    `${SSH_WAKE_START}\nMatch originalhost hetzner-dev exec "${platformBin} machine wake linux-1 --quiet"\nMatch all\n${SSH_WAKE_END}`,
  )

  writeFileSync(config, `${installed}\nHost later\n  User operator\n`)
  await applySshWake([{ alias: 'build', machineName: 'linux-2' }], { HOME: root }, platformBin)
  expect(readFileSync(config, 'utf8')).toContain(
    `${SSH_WAKE_START}\nMatch originalhost build exec "${platformBin} machine wake linux-2 --quiet"\nMatch all\n${SSH_WAKE_END}\nHost later`,
  )
  await applySshWake([], { HOME: root }, platformBin)
  expect(readFileSync(config, 'utf8')).toBe('Host later\n  User operator\n')
})

test('the managed block planner leaves text after the block untouched', () => {
  const existing = `before\n\n${SSH_WAKE_START}\nold\n${SSH_WAKE_END}\nafter\n`
  const platformBin = `/bin/${PLATFORM_SLUG}`
  expect(planSshWakeText(existing, [{ alias: 'dev', machineName: 'linux-1' }], platformBin)).toBe(
    `before\n\n${SSH_WAKE_START}\nMatch originalhost dev exec "${platformBin} machine wake linux-1 --quiet"\nMatch all\n${SSH_WAKE_END}\nafter\n`,
  )
})
