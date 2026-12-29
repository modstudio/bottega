import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
    expect(readRecordedSshRules(env)).toEqual({ rules: [], detail: undefined })
    const handWritten = 'Bash(ssh ops@box)'
    const base = { permissions: { allow: ['Bash(ssh *)'], ask: [handWritten] }, hooks: {} }
    const plan = planSettingsSshApprovals(base, readRecordedSshRules(env), env)
    expect(permissionLists(plan.settings.permissions).ask).toContain('Bash(ssh box)')
    expect(() =>
      plan.apply(() => {
        throw new Error('interrupted')
      }),
    ).toThrow('interrupted')
    const recorded = readRecordedSshRules(env)
    expect(recorded.rules).toContain('Bash(ssh box)')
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
