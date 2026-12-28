import { expect, test } from 'bun:test'
import { undeclaredMachineNameKeys } from './check-machine-name-declarations.ts'

test('only the machine identity keys may declare machine names', () => {
  expect(undeclaredMachineNameKeys(['machine.short_name', 'machine.browser_host'])).toEqual([
    'machine.browser_host',
  ])
  expect(undeclaredMachineNameKeys(['machine.wake.ssh_hosts', 'model_host.ssh_alias'])).toEqual([])
  expect(
    undeclaredMachineNameKeys([
      'machine.ssh.addresses',
      'machine.other_address',
      'machine.other_alias',
    ]),
  ).toEqual(['machine.other_address', 'machine.other_alias'])
})
