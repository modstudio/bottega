import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { SerializedSshHostEntry, SshLogin } from '../../../shared/ssh-host-entry.ts'
import {
  allowedMachines,
  externalDestination,
  externalKeyBody,
  requireAllowedOperator,
  selectsUnmanagedKey,
} from './ssh-external-policy.ts'

const id = (digit: string) => `10000000-0000-4000-8000-00000000000${digit}`
const login: SshLogin = {
  kind: 'external',
  user: 'operator',
  default: true,
  allowedMachineIds: 'all',
  approval: 'none',
}
function host(digit: string, key: string): SerializedSshHostEntry {
  return {
    id: id(digit),
    spaceId: id('9'),
    machineId: id(digit),
    name: `fixture-${digit}`,
    sshPublicKey: `ssh-ed25519 ${key}`,
    hostKey: 'ssh-ed25519 AQID',
    addresses: [
      { network: 'test-net', host: `192.0.2.${digit}`, port: 22 },
      { network: 'other-net', host: `198.51.100.${digit}`, port: 22 },
    ],
    logins: [{ ...login, kind: PLATFORM_SLUG }],
    signedAt: 1,
    signer: 'abcdefghijklmnopqrstuv',
    signature: '',
    wakeProvider: null,
    tunnelPublicKeys: [],
  }
}
const own = host('1', 'AAAA')
const allowed = host('2', 'BBBB')
const denied = host('3', 'CCCC')
const server = { ...host('4', 'DDDD'), machineId: null, sshPublicKey: null }
const hosts = [own, allowed, denied, server]
const target = { ...own, addresses: own.addresses.slice(0, 1) }

test.each([
  ['all', 'from="192.0.2.2" ssh-ed25519 BBBB\nfrom="192.0.2.3" ssh-ed25519 CCCC'],
  [[id('1'), id('2')], 'from="192.0.2.2" ssh-ed25519 BBBB'],
] as const)(
  'keys for %j exclude the login host and servers and restrict the source to shared networks',
  (selection, expected) => {
    expect(
      externalKeyBody(hosts, target, {
        ...login,
        allowedMachineIds: selection === 'all' ? selection : [...selection],
      }),
    ).toBe(expected)
  },
)

test.each([
  [id('1'), false],
  [id('2'), true],
  [id('3'), false],
] as const)('operator %s must actually be able to prove the new login', (machine, eligible) => {
  const check = () =>
    requireAllowedOperator(
      hosts,
      target,
      { ...login, allowedMachineIds: [id('1'), id('2')] },
      machine,
    )
  if (eligible) expect(check).not.toThrow()
  else expect(check).toThrow('fixture-2')
})

test.each(['host', 'user@@host', 'user@-option', 'user@host/path'])(
  'rejects an invalid external login destination %s',
  (invalid) => {
    expect(() => externalDestination(invalid, true)).toThrow('use user@name')
  },
)

test('allowed names must resolve to machines and unmanaged comments cannot stand in for real keys', () => {
  expect(allowedMachines('fixture-2', hosts)).toEqual([id('2')])
  expect(() => allowedMachines('fixture-4', hosts)).toThrow('unknown machine')
  expect(
    selectsUnmanagedKey('# ssh-ed25519 BBBB\nssh-rsa AAAA ssh-ed25519 BBBB', 'ssh-ed25519 BBBB'),
  ).toBe(false)
  expect(selectsUnmanagedKey('from="192.0.2.2" ssh-ed25519 BBBB comment', 'ssh-ed25519 BBBB')).toBe(
    true,
  )
})
