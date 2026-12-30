import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  formatDeclaredSshAddress,
  parseDeclaredSshAddresses,
  providerAddress,
} from './network-provider-policy.ts'

test('formatted addresses round-trip through declarations', () => {
  const addresses = [
    { network: 'public', host: '192.0.2.1', port: 22 },
    { network: 'private', host: '2001:db8::1', port: 2200 },
  ]
  const declarations = addresses.map(formatDeclaredSshAddress).join(',')
  expect(declarations).toBe('public=192.0.2.1:22,private=[2001:db8::1]:2200')
  expect(parseDeclaredSshAddresses(declarations)).toEqual(addresses)
})

test('a machine with no provider uses its declared address', () => {
  expect(providerAddress('', null)).toBeNull()
  expect(parseDeclaredSshAddresses('public=example.com:2222, lan=192.168.1.5')).toEqual([
    { network: 'public', host: 'example.com', port: 2222 },
    { network: 'lan', host: '192.168.1.5', port: 22 },
  ])
})

test('IPv6 declarations require brackets and accept bracketed default or explicit ports', () => {
  expect(() => parseDeclaredSshAddresses('lan=fe80::1')).toThrow(
    'IPv6 addresses must use brackets, for example lan=[fe80::1] or lan=[fe80::1]:22',
  )
  expect(parseDeclaredSshAddresses('lan=[fe80::1]')).toEqual([
    { network: 'lan', host: 'fe80::1', port: 22 },
  ])
  expect(parseDeclaredSshAddresses('lan=[fe80::1]:2222')).toEqual([
    { network: 'lan', host: 'fe80::1', port: 2222 },
  ])
})

test('a configured provider refuses a missing address', () => {
  expect(() => providerAddress('tailscale', null)).toThrow(
    `machine.network.provider tailscale ran but returned no address; get tailscale reporting an address, or clear the provider with ${PLATFORM_SLUG} config set --machine machine.network.provider ''`,
  )
})

test.each(['public=-bad', 'public=bad host', 'public=host:0', 'public=host;command'])(
  'unsafe declared address %s is refused',
  (value) => expect(() => parseDeclaredSshAddresses(value)).toThrow(),
)

test('address schema refusals name the bad declaration and expected form', () => {
  expect(() => parseDeclaredSshAddresses('public=my_host')).toThrow(
    'invalid SSH address declaration "public=my_host": expected <network>=<host>[:<port>] or <network>=[<IPv6>][:<port>]',
  )
})
