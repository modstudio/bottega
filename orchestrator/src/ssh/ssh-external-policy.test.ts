import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { SerializedSshHostEntry, SshLogin } from '../../../shared/ssh-host-entry.ts'
import {
  allowedMachines,
  externalDestination,
  externalKeyBody,
  formatAllowedMachines,
  loginsAfterRemoval,
  nextLogin,
  removalLogins,
  replacementAddresses,
  requireAllowedOperator,
  selectsUnmanagedKey,
  updatedLogins,
  validateMutation,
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
const allowed = { ...host('2', 'BBBB'), tunnelPublicKeys: ['ssh-ed25519 EEEE'] }
const denied = host('3', 'CCCC')
const server = { ...host('4', 'DDDD'), machineId: null, sshPublicKey: null }
const hosts = [own, allowed, denied, server]
const target = { ...own, addresses: own.addresses.slice(0, 1) }

test('formatted machine selections round-trip, including a machine named all', () => {
  const machines = [{ ...own, name: 'all' }, allowed]
  const names = new Map(machines.map(({ machineId, name }) => [machineId!, name]))
  for (const selection of ['all', [id('1')], [id('1'), id('2')]] as const) {
    const original = selection === 'all' ? selection : [...selection]
    const { text, omitted } = formatAllowedMachines(original, names)
    expect(allowedMachines(text, machines)).toEqual(original)
    expect(omitted).toBe(0)
  }
})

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

const serverWithLogin = { ...server, logins: [login] }
const otherLogin = { ...login, user: 'reader', default: false }

test.each([
  {
    name: 'first server login requires a machine selection',
    host: { ...server, logins: [] },
    request: { verb: 'add' },
    user: login.user,
    error: 'needs --machines',
  },
  {
    name: 'first server login is the default',
    host: { ...server, logins: [] },
    request: { verb: 'add', machines: 'fixture-2' },
    user: login.user,
    expected: { ...login, allowedMachineIds: [id('2')] },
  },
  {
    name: 'another server login is allowed',
    host: serverWithLogin,
    request: { verb: 'add', machines: 'all' },
    user: otherLogin.user,
    expected: otherLogin,
  },
  {
    name: 'new machine login allows all machines',
    host: own,
    request: { verb: 'add' },
    user: otherLogin.user,
    expected: otherLogin,
  },
  {
    name: 'managed login cannot be changed',
    host: own,
    request: { verb: 'set' },
    user: login.user,
    error: 'managed machine login',
  },
  {
    name: 'set requires an existing external login',
    host: serverWithLogin,
    request: { verb: 'set' },
    user: otherLogin.user,
    error: 'ssh add',
  },
  {
    name: 'set can change allowed machines',
    host: serverWithLogin,
    request: { verb: 'set', machines: 'fixture-2' },
    user: login.user,
    expected: { ...login, allowedMachineIds: [id('2')] },
  },
] satisfies Array<{
  name: string
  host: SerializedSshHostEntry
  request: Parameters<typeof nextLogin>[0]
  user: string
  error?: string
  expected?: SshLogin
}>)('next login: $name', ({ host, request, user, expected, error }) => {
  const decide = () => nextLogin(request, hosts, host, user, host.name)
  if (error) expect(decide).toThrow(error)
  else expect(decide()).toEqual(expected!)
})

const restrictedLogin: SshLogin = { ...login, allowedMachineIds: [id('2'), id('3')] }

test.each([
  [undefined, undefined],
  ['fixture-3,fixture-2', undefined],
  ['fixture-2', 'ssh set to change --machines'],
  ['all', 'ssh set to change --machines'],
] as const)(
  'repeated add with machine selection %s repairs only the existing policy',
  (machines, error) => {
    const repair = () =>
      nextLogin(
        { verb: 'add', machines },
        hosts,
        { ...server, logins: [restrictedLogin] },
        login.user,
        server.name,
      )
    if (error) expect(repair).toThrow(error)
    else {
      const repaired = repair()
      expect(repaired).toEqual({
        ...restrictedLogin,
        allowedMachineIds: machines ? [id('3'), id('2')] : [id('2'), id('3')],
      })
    }
  },
)

test.each([
  {
    name: 'set on an unknown host',
    host: undefined,
    request: { verb: 'set', default: true },
    error: 'unknown SSH host',
  },
  {
    name: 'host key on an existing server',
    host: server,
    request: { verb: 'add', hostKey: 'SHA256:new' },
    error: 'existing accepted host key must be used',
  },
  {
    name: 'address change on a machine',
    host: own,
    request: { verb: 'set', address: ['public=192.0.2.8'] },
    error: 'machine.ssh.addresses',
  },
  {
    name: 'address on add for an existing server',
    host: server,
    request: { verb: 'add', address: ['public=192.0.2.8'] },
    error: 'ssh set to replace server addresses',
  },
  {
    name: 'default change on a machine',
    host: own,
    request: { verb: 'set', default: true },
    error: 'managed machine login is always the default',
  },
  { name: 'set without changes', host: server, request: { verb: 'set' }, error: 'set requires' },
  {
    name: 'address change on a server',
    host: server,
    request: { verb: 'set', address: ['public=192.0.2.8'] },
  },
  { name: 'default change on a server', host: server, request: { verb: 'set', default: true } },
  {
    name: 'host key on a new server',
    host: undefined,
    request: { verb: 'add', hostKey: 'SHA256:new' },
  },
] satisfies Array<{
  name: string
  host: SerializedSshHostEntry | undefined
  request: Parameters<typeof validateMutation>[0]
  error?: string
}>)('allowed changes: $name', ({ host, request, error }) => {
  const validate = () => validateMutation(request, 'fixture-4', host)
  if (error) expect(validate).toThrow(error)
  else expect(validate).not.toThrow()
})

test.each([
  [undefined, server.addresses],
  [
    ['public=192.0.2.8:2222', 'new-net=198.51.100.8'],
    [
      { network: 'public', host: '192.0.2.8', port: 2222 },
      { network: 'new-net', host: '198.51.100.8', port: 22 },
    ],
  ],
] satisfies Array<[string[] | undefined, SerializedSshHostEntry['addresses']]>)(
  'address replacement %j uses the entire supplied list',
  (replacement, expected) => {
    expect(replacementAddresses(server.addresses, replacement)).toEqual(expected)
  },
)

const multiLogin = { ...server, logins: [login, otherLogin] }
test.each([
  { name: 'whole server', host: multiLogin, users: [login.user, otherLogin.user] },
  {
    name: 'one external login with via',
    host: multiLogin,
    user: otherLogin.user,
    via: 'alias',
    users: [otherLogin.user],
  },
  {
    name: 'whole server with via',
    host: multiLogin,
    via: 'alias',
    error: 'remove <user>@fixture-4 with --via',
  },
  { name: 'whole machine', host: own, error: 'name an external login' },
  {
    name: 'managed machine login',
    host: own,
    user: login.user,
    error: 'only an existing external',
  },
  { name: 'unknown login', host: multiLogin, user: 'missing', error: 'only an existing external' },
] satisfies Array<{
  name: string
  host: SerializedSshHostEntry
  user?: string
  via?: string
  error?: string
  users?: string[]
}>)('removal selection: $name', ({ host, user, via, users, error }) => {
  const select = () => removalLogins(host, user, via)
  if (error) expect(select).toThrow(error)
  else expect(select().map((item) => item.user)).toEqual(users!)
})

test.each([
  {
    name: 'remove default',
    logins: [login, otherLogin],
    removed: login,
    expected: [{ ...otherLogin, default: true }],
    defaultUser: otherLogin.user,
  },
  {
    name: 'remove non-default',
    logins: [login, otherLogin],
    removed: otherLogin,
    expected: [login],
    defaultUser: undefined,
  },
  {
    name: 'remove last login',
    logins: [login],
    removed: login,
    expected: [],
    defaultUser: undefined,
  },
])('next default after $name', ({ logins, removed, expected, defaultUser }) => {
  expect(loginsAfterRemoval(logins, removed)).toEqual({ logins: [...expected], defaultUser })
})

test.each([
  [false, [login.user]],
  [true, [otherLogin.user]],
] as const)('setting default=%s leaves exactly one default', (makeDefault, defaults) => {
  const changed = nextLogin(
    { verb: 'set', default: makeDefault },
    hosts,
    multiLogin,
    otherLogin.user,
    server.name,
  )
  expect(
    updatedLogins(multiLogin.logins, changed, makeDefault)
      .filter((item) => item.default)
      .map((item) => item.user),
  ).toEqual([...defaults])
})

test('changing approval requires set for an existing login and other edits preserve it', () => {
  const host = { ...serverWithLogin, logins: [{ ...login, approval: 'ask' as const }] }
  const destination = `${login.user}@${host.name}`
  expect(nextLogin({ verb: 'add' }, hosts, host, login.user, host.name).approval).toBe('ask')
  expect(
    nextLogin({ verb: 'set', machines: 'all' }, hosts, host, login.user, host.name).approval,
  ).toBe('ask')
  expect(
    nextLogin({ verb: 'set', approval: 'none' }, hosts, host, login.user, host.name).approval,
  ).toBe('none')
  expect(() =>
    nextLogin({ verb: 'add', approval: 'none' }, hosts, host, login.user, host.name),
  ).toThrow(`ssh set ${destination} --approval none`)
})
