import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  const table = (command: string) => () => ({
    error: null,
    facts: [
      {
        pid: process.ppid,
        ppid: 1,
        command,
        pgid: 1,
        cpu: 0,
        ageSeconds: 0,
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
    expect(
      sshApprovalRefusal(destination, { HOME: home }, () => ({ facts: [], error: 'unavailable' })),
    ).toContain('process table unavailable')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
