import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { sshApprovalRules } from './ssh-approval-rules.ts'

test('approval rules distinguish the default SSH login from bare server removal', () => {
  const normal = { user: 'current', kind: 'external', approval: 'none' } as const
  const ask = { user: 'ops', kind: 'external', approval: 'ask' } as const
  const rules = sshApprovalRules({ hosts: [{ name: 'box', logins: [normal, ask] }] })
  expect(rules).toContain('Bash(*/ssh * -l ops box *)')
  expect(rules).toContain('Bash(*/scp * ops@box:** *)')
  expect(rules).toContain(`Bash(*/${PLATFORM_SLUG} ssh open * ops@box *)`)
  expect(rules).toContain(`Bash(${PLATFORM_SLUG} ssh remove * box)`)
  expect(rules).not.toContain('Bash(ssh box)')
  expect(rules).not.toContain('Bash(ssh current@box)')
  expect(sshApprovalRules({ hosts: [{ name: 'box', logins: [ask, normal] }] })).toContain(
    'Bash(ssh box)',
  )
  expect(sshApprovalRules({ hosts: [{ name: 'box', logins: [normal] }] })).toEqual([])
})
