import { expect, test } from 'bun:test'
import { parseDeclaredSshAddresses, providerAddress } from './network-provider-policy.ts'

test('a machine with no provider uses its declared address', () => {
  expect(providerAddress('', null)).toBeNull()
  expect(parseDeclaredSshAddresses('public=example.com:2222,lan=192.168.1.5')).toEqual([
    { network: 'public', host: 'example.com', port: 2222 },
    { network: 'lan', host: '192.168.1.5', port: 22 },
  ])
})

test('a configured provider refuses a missing address', () => {
  expect(() => providerAddress('tailscale', null)).toThrow(
    'machine.network.provider tailscale did not provide an address',
  )
})

test.each(['public=-bad', 'public=bad host', 'public=host:0', 'public=host;command'])(
  'unsafe declared address %s is refused',
  (value) => expect(() => parseDeclaredSshAddresses(value)).toThrow(),
)
