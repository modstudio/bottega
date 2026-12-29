import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import { managedSshFiles } from '../ssh/ssh-file-layout.ts'
import { hostsHeader, metadataLine } from '../ssh/ssh-open-policy.ts'
import { permissionLists } from './settings.ts'
import {
  planSettingsSshApprovals,
  readRecordedSshRules,
  withoutRecordedSshRules,
} from './settings-ssh-approvals.ts'

test('interrupted settings writes keep generated asks attributable and preserve hand-written rules', () => {
  const home = mkdtempSync(join(tmpdir(), 'settings-ssh-approval-'))
  try {
    const env = { HOME: home, [STATE_HOME_ENV]: join(home, 'state') }
    mkdirSync(join(home, '.ssh'))
    const path = join(home, '.ssh', managedSshFiles.hosts)
    writeFileSync(
      path,
      [
        hostsHeader,
        metadataLine('laptop', [
          { name: 'box', logins: [{ user: 'ops', kind: 'external', approval: 'ask' }] },
        ]),
        'Host box',
        '',
      ].join('\n'),
    )
    expect(readRecordedSshRules(env)).toEqual({ rules: [], times: new Map(), detail: undefined })
    const handWritten = 'Bash(ssh ops@box)'
    const base = { permissions: { allow: ['Bash(ssh *)'], ask: [handWritten] }, hooks: {} }
    const plan = planSettingsSshApprovals(base, readRecordedSshRules(env), env)
    expect(permissionLists(plan.settings.permissions).ask).toContain('Bash(ssh box)')
    const settingsPath = join(home, 'settings.json')
    expect(() =>
      plan.apply(() => {
        writeFileSync(settingsPath, JSON.stringify(plan.settings))
        throw new Error('interrupted')
      }),
    ).toThrow('interrupted')
    const recorded = readRecordedSshRules(env)
    expect(recorded.times.get('Bash(ssh box)')).toBeNull()
    expect(recorded.rules).not.toContain(handWritten)
    const source = withoutRecordedSshRules(plan.settings, recorded.rules)
    writeFileSync(path, 'unreadable metadata')
    const retained = planSettingsSshApprovals(source, recorded, env)
    expect(retained.details[0]).toContain('host metadata unavailable')
    expect(retained.settings).toEqual(plan.settings)
    rmSync(path)
    const cleared = planSettingsSshApprovals(source, recorded, env)
    expect(cleared.apply(() => cleared.settings)).toEqual(base)
    expect(readRecordedSshRules(env).rules).toEqual([])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('released rule times survive when settings add a second ask login', () => {
  const home = mkdtempSync(join(tmpdir(), 'settings-ssh-rule-times-'))
  try {
    const env = { HOME: home, [STATE_HOME_ENV]: home }
    const ledger = join(home, 'ssh-approval-rules.json')
    const releasedRule = 'Bash(ssh ops@box)'
    const releasedTime = new Date('2025-01-01T00:00:00Z')
    writeFileSync(ledger, JSON.stringify([releasedRule]), { mode: 0o600 })
    utimesSync(ledger, releasedTime, releasedTime)
    const recorded = readRecordedSshRules(env)
    expect(recorded.times.get(releasedRule)).toBe(releasedTime.getTime())
    mkdirSync(join(home, '.ssh'))
    writeFileSync(
      join(home, '.ssh', managedSshFiles.hosts),
      [
        hostsHeader,
        metadataLine('laptop', [
          {
            name: 'box',
            logins: [
              { user: 'ops', kind: 'external', approval: 'ask' },
              { user: 'backup', kind: 'external', approval: 'ask' },
            ],
          },
        ]),
        'Host box',
        '',
      ].join('\n'),
    )
    const plan = planSettingsSshApprovals({ permissions: {}, hooks: {} }, recorded, env)
    const lastDuringWrite = plan.apply(() => {
      writeFileSync(join(home, 'settings.json'), JSON.stringify(plan.settings))
      expect(readRecordedSshRules(env).times.get('Bash(ssh backup@box)')).toBeNull()
      return Date.now()
    })
    const { times } = readRecordedSshRules(env)
    expect(times.get(releasedRule)).toBe(releasedTime.getTime())
    expect(times.get('Bash(ssh backup@box)')).toBeGreaterThanOrEqual(lastDuringWrite)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
