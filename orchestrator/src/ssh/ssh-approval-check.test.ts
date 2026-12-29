import { expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import { sshApprovalRefusal } from './ssh-approval-check.ts'
import { sshApprovalRules } from './ssh-approval-rules.ts'
import { managedSshFiles } from './ssh-file-layout.ts'
import { hostsHeader, metadataLine, type OpenHost } from './ssh-open-policy.ts'

test('managed SSH approval distinguishes workers, terminal, supported settings, and other agents', () => {
  const home = mkdtempSync(join(tmpdir(), 'ssh-approval-check-'))
  const destination = 'ops@box'
  const hosts: OpenHost[] = [
    { name: 'box', logins: [{ user: 'ops', kind: 'external', approval: 'ask' }] },
  ]
  const table =
    (command: string, ageSeconds = 0) =>
    () => ({
      error: null,
      facts: [
        {
          pid: process.ppid,
          ppid: 1,
          command,
          pgid: 1,
          cpu: 0,
          ageSeconds,
          startTime: '',
          cwd: null,
          cwdVerified: false,
        },
        {
          pid: 1,
          ppid: 0,
          command: 'init',
          pgid: 1,
          cpu: 0,
          ageSeconds: 0,
          startTime: '',
          cwd: null,
          cwdVerified: false,
        },
      ],
    })
  try {
    mkdirSync(join(home, '.ssh'))
    mkdirSync(join(home, '.claude'))
    writeFileSync(
      join(home, '.ssh', managedSshFiles.hosts),
      [hostsHeader, metadataLine('laptop', hosts), 'Host box', ''].join('\n'),
    )
    expect(
      sshApprovalRefusal(destination, { HOME: home, BOTTEGA_DEPTH: '1' }, table('sh')),
    ).toContain('worker')
    expect(sshApprovalRefusal(destination, { HOME: home }, table('sh'))).toBeUndefined()
    expect(sshApprovalRefusal(destination, { HOME: home }, table('codex'))).toContain('cannot ask')
    expect(sshApprovalRefusal(destination, { HOME: home }, table('claude'))).toContain(
      'machine settings apply',
    )
    writeFileSync(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({ permissions: { ask: sshApprovalRules({ hosts }) } }),
    )
    expect(sshApprovalRefusal(destination, { HOME: home }, table('claude'))).toBeUndefined()
    const env = { HOME: home, [STATE_HOME_ENV]: home }
    const ledger = join(home, 'ssh-approval-rules.json')
    const generatedRule = 'Bash(ssh ops@box)'
    const recordTime = (time: number | null) =>
      writeFileSync(ledger, JSON.stringify({ [generatedRule]: time }), { mode: 0o600 })
    recordTime(Date.now() - 5_000)
    expect(sshApprovalRefusal(destination, env, table('claude', 2))).toBeUndefined()
    expect(sshApprovalRefusal(destination, env, table('claude', 10))).toContain('newer')
    expect(sshApprovalRefusal(destination, env, table('claude', NaN))).toContain('age is unknown')
    expect(
      sshApprovalRefusal(destination, env, () => {
        recordTime(Date.now() - 2_000)
        return table('claude', 1)()
      }),
    ).toContain('Start a new Claude Code session')
    recordTime(Date.now() - 5_000)
    chmodSync(ledger, 0o644)
    expect(sshApprovalRefusal(destination, env, table('claude', 2))).toContain(
      'could not be established',
    )
    chmodSync(ledger, 0o600)
    recordTime(null)
    expect(sshApprovalRefusal(destination, env, table('claude'))).toContain('age is unknown')
    expect(
      sshApprovalRefusal(destination, { HOME: home }, () => ({ facts: [], error: 'unavailable' })),
    ).toContain('process table unavailable')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
