// concern: loopback SSH key-transaction proof outside the process-free gate
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { ed25519 } from '@noble/curves/ed25519.js'
import { tunnelForwardingKey } from '../orchestrator/src/setup/ssh-tunnels-policy.ts'
import { signSshHostEntry } from '../orchestrator/src/ssh/ssh-entry.ts'
import { machineSshKey } from '../orchestrator/src/ssh/ssh-file-layout.ts'
import { keyFileScript } from '../orchestrator/src/ssh/ssh-key-session.ts'
import { transactKeyBlock } from '../orchestrator/src/ssh/ssh-key-transaction.ts'
import {
  KeyConnectionError,
  type KeyTarget,
  openKeySession,
  pinnedSshArgs,
  probeKeyLogin,
} from '../orchestrator/src/ssh/ssh-key-transport.ts'
import { listAcceptedSshHosts } from '../orchestrator/src/ssh/ssh-list.ts'
import { refreshSshFiles } from '../orchestrator/src/ssh/ssh-refresh.ts'
import { approvalMatches, planSshBlock } from '../orchestrator/src/ssh/ssh-render.ts'
import { confirmSshHostKey } from '../orchestrator/src/ssh/ssh-server-host-key.ts'
import { startBounded, startBoundedSync, startParentBound } from '../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../shared/brand.ts'
import { shellQuote } from '../shared/shell-quote.ts'
import { serializeSshHostEntry } from '../shared/ssh-host-entry.ts'
import { STATE_HOME_ENV } from '../shared/state-directory.ts'
import type { TrustState } from '../shared/trust-log.ts'

function run(argv: string[]) {
  const result = startBoundedSync(argv, { budget: 'setup-command' })
  assert.equal(result.exitCode, 0, result.stderr)
}

function loopbackPort(): number {
  const listener = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: { data() {} },
  })
  const port = listener.port
  listener.stop(true)
  return port
}

function proveApprovalMatch(input: {
  root: string
  daemonLog: string
  identity: string
  target: KeyTarget
}): void {
  const { root, daemonLog, identity, target } = input
  const check = join(root, 'approval-check')
  const config = join(root, 'approval-config')
  const known = join(root, 'approval-known-hosts')
  writeFileSync(known, `box ${target.hostKey}\n`)
  writeFileSync(
    config,
    [
      'Host box',
      '  HostName 127.0.0.1',
      `  Port ${target.address.port}`,
      `  User ${target.user}`,
      `  IdentityFile "${identity}"`,
      '  IdentitiesOnly yes',
      '  BatchMode yes',
      '  HostKeyAlias box',
      `  UserKnownHostsFile "${known}"`,
      '  GlobalKnownHostsFile /dev/null',
      '  StrictHostKeyChecking yes',
      ...approvalMatches(
        { name: 'box', logins: [{ user: target.user, kind: 'external', approval: 'ask' }] },
        check,
      ),
      '',
    ].join('\n'),
  )
  const ssh = (args: string[]) =>
    startBoundedSync(['ssh', '-F', config, ...args], { budget: 'setup-command' })
  for (const script of [undefined, 'exit 1', 'kill -TERM $$']) {
    if (script) writeFileSync(check, `#!/bin/sh\n${script}\n`, { mode: 0o700 })
    for (const args of [[`${target.user}@box`], ['-l', target.user, 'box'], ['box']]) {
      const result = ssh(['-G', ...args])
      assert.equal(result.exitCode, 0, result.stderr)
      assert.match(
        result.stdout,
        /^proxycommand .*SSH connection blocked by the approval check.*$/m,
      )
    }
  }
  assert.doesNotMatch(
    ssh(['-G', `${target.user === 'ops' ? 'laptop' : 'ops'}@box`]).stdout,
    /^proxycommand .*SSH connection blocked by the approval check.*$/m,
  )
  writeFileSync(check, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
  const allowed = ssh(['box', 'printf ssh-approval-allowed'])
  assert.equal(allowed.exitCode, 0, allowed.stderr)
  assert.equal(allowed.stdout, 'ssh-approval-allowed')
  // The daemon logs an earlier disconnect late, so only accepted keys prove a contact.
  const accepted = () => readFileSync(daemonLog, 'utf8').match(/Accepted publickey/g)?.length ?? 0
  const before = accepted()
  assert.ok(before > 0)
  writeFileSync(check, '#!/bin/sh\necho "SSH test approval refused" >&2\nexit 1\n')
  const denied = ssh(['box', 'printf ssh-approval-refused'])
  assert.notEqual(denied.exitCode, 0)
  assert.equal(denied.stdout, '')
  assert.equal(denied.stderr.match(/SSH test approval refused/g)?.length, 1)
  assert.equal(accepted(), before)
}

async function proveForwardingKey(input: {
  sshd: string
  root: string
  config: string
  hostKey: string
  account: string
}): Promise<void> {
  const { sshd, root, config, hostKey, account } = input
  const identity = join(root, 'tunnel')
  run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', identity])
  const key = readFileSync(`${identity}.pub`, 'utf8').trim().split(' ').slice(0, 2).join(' ')
  const authorized = join(root, 'tunnel-authorized')
  writeFileSync(
    authorized,
    `${tunnelForwardingKey(key, ['127.0.0.1', 'box'], 'from="127.0.0.1"')}\n`,
    {
      mode: 0o600,
    },
  )
  const known = join(root, 'tunnel-known')
  writeFileSync(known, `tunnel-smoke ${hostKey}\n`, { mode: 0o600 })
  const port = loopbackPort()
  const tunnelConfig = join(root, 'tunnel_config')
  writeFileSync(
    tunnelConfig,
    readFileSync(config, 'utf8')
      .split('\n')
      .filter(
        (line) => !/^(Port|PidFile|AuthorizedKeysFile|ForceCommand|AllowTcpForwarding) /.test(line),
      )
      .concat(
        `Port ${port}`,
        `PidFile ${join(root, 'tunnel-pid')}`,
        `AuthorizedKeysFile ${authorized}`,
        'AllowTcpForwarding yes',
        '',
      )
      .join('\n'),
  )
  run([sshd, '-t', '-f', tunnelConfig])
  const daemonLog = join(root, 'tunnel-sshd.log')
  const daemon = startParentBound([sshd, '-D', '-E', daemonLog, '-f', tunnelConfig], {
    name: 'forwarding key loopback sshd proof',
    inheritStdio: true,
  })
  try {
    await Bun.sleep(300)
    assert.equal(
      daemon.exitCode,
      null,
      existsSync(daemonLog) ? readFileSync(daemonLog, 'utf8') : '',
    )
    await proveTunnelChannels({ identity, port, known, account })
  } finally {
    daemon.kill()
    await daemon.exited
  }
}

async function proveTunnelChannels(input: {
  identity: string
  port: number
  known: string
  account: string
}): Promise<void> {
  const { identity, port, known, account } = input
  const ssh = [
    'ssh',
    '-T',
    '-F',
    'none',
    '-i',
    identity,
    '-p',
    String(port),
    ...[
      'BatchMode=yes',
      'IdentitiesOnly=yes',
      'IdentityAgent=none',
      'HostKeyAlias=tunnel-smoke',
      `UserKnownHostsFile="${known}"`,
      'GlobalKnownHostsFile=/dev/null',
      'StrictHostKeyChecking=yes',
      'ExitOnForwardFailure=yes',
      'ConnectTimeout=2',
    ].flatMap((option) => ['-o', option]),
  ]
  const destination = `${account}@127.0.0.1`
  const body = 'forwarded over the tunnel'
  const http = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(body) })
  const local = loopbackPort()
  const socks = loopbackPort()
  const forward = startParentBound(
    [
      ...ssh,
      '-N',
      '-L',
      `127.0.0.1:${local}:127.0.0.1:${http.port}`,
      '-D',
      `127.0.0.1:${socks}`,
      destination,
    ],
    { name: 'forwarding key smoke client', inheritStdio: true },
  )
  try {
    const localRequest = await readTunnelHttp(['--noproxy', '*'], local)
    assert.equal(localRequest, body)
    const socksRequest = await readTunnelHttp(
      ['--noproxy', '', '--socks5-hostname', `127.0.0.1:${socks}`],
      http.port!,
    )
    assert.equal(socksRequest, body)
    for (const command of [[], ['printf shell-should-not-run']]) {
      const result = startBoundedSync([...ssh, destination, ...command], {
        budget: 'setup-command',
      })
      // macOS has no /bin/false, so its login shell answers 127; 255 would mean SSH itself failed.
      assert.ok([1, 127].includes(result.exitCode ?? -1), result.stderr)
      assert.equal(result.stdout, '')
    }
    const denied = startBoundedSync([...ssh, '-W', `192.0.2.1:${http.port}`, destination], {
      budget: 'setup-command',
    })
    assert.notEqual(denied.exitCode, 0)
    assert.match(denied.stderr, /administratively prohibited/)
  } finally {
    forward.kill()
    await forward.exited
    http.stop(true)
  }
}

async function readTunnelHttp(options: string[], port: number): Promise<string> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const request = await fetchTunnelHttp(options, port)
    if (request !== null) return request
    await Bun.sleep(50)
  }
  throw new Error(`SSH tunnel did not answer on loopback port ${port}`)
}

async function fetchTunnelHttp(options: string[], port: number): Promise<string | null> {
  const result = await startBounded(
    ['curl', '--fail', '--silent', '--max-time', '1', ...options, `http://127.0.0.1:${port}/`],
    { budget: 'setup-command' },
  )
  return result.exitCode === 0 ? result.stdout : null
}

function retiredKeyHosts(ids: string[], keys: string[], target: KeyTarget, trust: TrustState) {
  const own = ids[0]!
  return ids.map((id, index) => {
    const secret = new Uint8Array(32).fill(index + 1)
    const signingPublicKey = ed25519.getPublicKey(secret)
    const signer = String(index).repeat(22)
    trust.keys.set(signer, {
      keyId: signer,
      label: id,
      signingPublicKey,
      publicKey: new Uint8Array(32),
    })
    return serializeSshHostEntry(
      signSshHostEntry(
        {
          id,
          machineId: id,
          spaceId: own,
          name: `fixture-${index}`,
          addresses: [target.address],
          sshPublicKey: keys[index]!,
          hostKey: target.hostKey,
          logins: [
            {
              kind: PLATFORM_SLUG,
              user: target.user,
              default: true,
              allowedMachineIds: 'all',
              approval: 'none',
            },
          ],
          tunnelPublicKeys: [],
          wakeProvider: null,
          signer,
          signedAt: 1,
        },
        secret,
      ),
    )
  })
}

async function proveRetiredKey(input: {
  root: string
  home: string
  target: KeyTarget
  keptIdentity: string
  keptKey: string
}) {
  const { root, home, target, keptIdentity, keptKey } = input
  const revokedIdentity = join(root, 'retired-fixture')
  run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', revokedIdentity])
  const retiredKey = readFileSync(`${revokedIdentity}.pub`, 'utf8')
    .trim()
    .split(' ')
    .slice(0, 2)
    .join(' ')
  const ids = [Bun.randomUUIDv7(), Bun.randomUUIDv7(), Bun.randomUUIDv7()]
  const own = ids[0]!
  const keys = [keptKey, keptKey, retiredKey]
  const trust: TrustState = {
    head: new Uint8Array(32),
    recoveryPublicKey: new Uint8Array(32),
    keys: new Map(),
    revoked: new Map(),
  }
  const hosts = retiredKeyHosts(ids, keys, target, trust)
  const env = { HOME: home, [STATE_HOME_ENV]: join(root, 'retirement-state') }
  const refresh = () =>
    refreshSshFiles({
      env,
      platformBin: join(root, 'unused-cli'),
      identity: () => ({ id: own, user: target.user }),
      list: () =>
        listAcceptedSshHosts(
          {
            whoami: async () => ({
              user: { id: own },
              personalSpaceId: own,
              activeSpaceId: own,
              memberships: [],
            }),
            listSshHosts: async () => ({ hosts, nextCursor: null }),
          },
          env,
          { readTrustLog: async () => [] },
          {
            trustState: async () => trust,
            readState: () => ({}),
            writeState: () => {},
          },
        ),
      external: async () => [],
      reconcileTunnels: async () => ({ changed: false, message: null }),
    })
  const knownHosts = join(root, 'retirement-known-hosts')
  writeFileSync(knownHosts, `managed-key-write ${target.hostKey}\n`)
  const probe = (identity: string) =>
    startBoundedSync([...pinnedSshArgs({ target, knownHosts, identity }), 'true'], {
      budget: 'setup-command',
    })
  assert.equal((await refresh()).status, 'refreshed')
  const before = probe(revokedIdentity)
  assert.equal(before.exitCode, 0, before.stderr)
  const revoked = '2'.repeat(22)
  trust.revoked.set(revoked, trust.keys.get(revoked)!.signingPublicKey)
  trust.keys.delete(revoked)
  assert.equal((await refresh()).status, 'refreshed')
  const after = probe(revokedIdentity)
  assert.equal(after.exitCode, 255, after.stderr)
  assert.match(after.stderr, /Permission denied/)
  const kept = probe(keptIdentity)
  assert.equal(kept.exitCode, 0, kept.stderr)
}

const sshd = Bun.which('sshd') ?? '/usr/sbin/sshd'
assert.ok(existsSync(sshd), 'Install OpenSSH sshd before running this smoke test')
assert.ok(Bun.which('curl'), 'Install curl before running this smoke test')
const root = mkdtempSync(join(tmpdir(), 'ssh-key-smoke-'))
const previousHome = process.env.HOME
const account = userInfo().username
let server: Bun.Subprocess | undefined
try {
  const raceHome = join(root, 'lock-race')
  const raceLock = join(raceHome, '.ssh', '.authorized_keys.lock')
  const shimDirectory = join(root, 'lock-shim')
  mkdirSync(raceLock, { recursive: true })
  mkdirSync(shimDirectory)
  writeFileSync(
    join(shimDirectory, 'mkdir'),
    `#!/bin/sh
if [ "$#" -eq 1 ] && [ -d "$1" ]; then
  /bin/mkdir "$1"
  rmdir "$1"
  exit 1
fi
exec /bin/mkdir "$@"
`,
    { mode: 0o700 },
  )
  const race = startBoundedSync(
    ['sh', '-c', keyFileScript, 'sh', account, '5', PLATFORM_SLUG, '0'],
    {
      budget: 'setup-command',
      env: { ...process.env, HOME: raceHome, PATH: `${shimDirectory}:${process.env.PATH}` },
      stdin: 'restore\n',
    },
  )
  assert.equal(race.exitCode, 0, race.stderr)
  assert.match(race.stdout, /^snapshot\n/)
  assert.equal(race.stderr, '')
  assert.ok(!existsSync(raceLock))
  assert.ok(!existsSync(join(raceHome, '.ssh', 'authorized_keys')))
  console.log('POSIX key session recovers from a lock released during mkdir')

  const home = join(root, 'remote')
  const homeSsh = join(home, '.ssh')
  const clientHome = join(root, 'client')
  const clientSsh = join(clientHome, '.ssh')
  mkdirSync(homeSsh, { recursive: true, mode: 0o700 })
  mkdirSync(clientSsh, { recursive: true, mode: 0o700 })
  const file = join(homeSsh, 'authorized_keys')
  // Keep authentication separate from the test file to let the smoke exercise missing-file creation.
  const hostFile = join(root, 'host')
  const identity = join(clientSsh, machineSshKey)
  for (const path of [hostFile, identity])
    run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', path])
  const publicKey = readFileSync(`${identity}.pub`, 'utf8').trim().split(' ').slice(0, 2).join(' ')
  const hostKey = readFileSync(`${hostFile}.pub`, 'utf8').trim().split(' ').slice(0, 2).join(' ')
  const bootstrap = join(root, 'bootstrap')
  writeFileSync(bootstrap, `${publicKey}\n`, { mode: 0o600 })
  const port = loopbackPort()
  assert.ok(port >= 1024)
  const wrapper = join(root, 'command')
  writeFileSync(
    wrapper,
    `#!/bin/sh\nexport HOME=${shellQuote(home)}\nexec sh -c "$SSH_ORIGINAL_COMMAND"\n`,
    { mode: 0o700 },
  )
  // Repeated refused logins are deliberate here, and newer servers block their source address.
  const penalties = startBoundedSync(
    [sshd, '-t', '-f', '/dev/null', '-h', hostFile, '-o', 'PerSourcePenalties=no'],
    { budget: 'setup-command' },
  )
  const config = join(root, 'sshd_config')
  const daemonLog = join(root, 'sshd.log')
  writeFileSync(
    config,
    [
      'ListenAddress 127.0.0.1',
      `Port ${port}`,
      `HostKey ${hostFile}`,
      `PidFile ${join(root, 'pid')}`,
      `AuthorizedKeysFile ${bootstrap} ${file}`,
      `ForceCommand ${wrapper}`,
      `AllowUsers ${account}`,
      'StrictModes no',
      ...(process.platform === 'linux' ? ['UsePAM yes'] : []),
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'AllowTcpForwarding no',
      ...(penalties.exitCode === 0 ? ['PerSourcePenalties no'] : []),
      '',
    ].join('\n'),
  )
  run([sshd, '-t', '-f', config])
  server = startParentBound([sshd, '-D', '-E', daemonLog, '-f', config], {
    name: 'loopback sshd smoke test',
    inheritStdio: true,
  })
  await Bun.sleep(300)
  assert.equal(server.exitCode, null, existsSync(daemonLog) ? readFileSync(daemonLog, 'utf8') : '')
  process.env.HOME = clientHome
  const target: KeyTarget = {
    address: { network: 'public', host: '127.0.0.1', port },
    user: account,
    hostKey,
  }
  proveApprovalMatch({ root, daemonLog, identity, target })
  console.log('Real loopback SSH reached only when the approval check permitted it')
  const original = '# keep this line exactly\r\n'
  const read = () => readFileSync(file, 'latin1')
  const open = () => openKeySession(target)
  const verify = async () => assert.equal(await probeKeyLogin(target), 'accepted')
  const input = { open, body: publicKey, verify, retry: 'smoke-ssh-keys' }

  const fingerprint =
    'SHA256:' +
    createHash('sha256')
      .update(Buffer.from(hostKey.split(' ')[1]!, 'base64'))
      .digest('base64url')
      .replace(/-/g, '+')
      .replace(/_/g, '/')
  await assert.rejects(
    confirmSshHostKey(target.address, 'SHA256:wrong', () => {}),
    /not confirmed/,
  )
  assert.equal(await confirmSshHostKey(target.address, fingerprint, () => {}), hostKey)
  await assert.rejects(
    openKeySession({ ...target, hostKey: publicKey }),
    (error: unknown) =>
      error instanceof KeyConnectionError &&
      error.kind === 'host-key' &&
      /Host key verification failed/.test(error.message),
  )

  await verify()
  writeFileSync(file, original, { mode: 0o640 })
  await transactKeyBlock(input)
  assert.equal(read(), planSshBlock(original, file, publicKey, 'bottom'))
  assert.equal(statSync(file).mode & 0o777, 0o640)

  writeFileSync(file, original)
  await assert.rejects(
    transactKeyBlock({
      ...input,
      verify: async () => {
        const wrongKey = join(clientSsh, 'temporarily-missing')
        renameSync(identity, wrongKey)
        try {
          await verify()
        } finally {
          renameSync(wrongKey, identity)
        }
      },
    }),
  )
  assert.equal(read(), original)
  await assert.rejects(
    transactKeyBlock({ ...input, record: async () => ({ outcome: 'absent' }) }),
    /restored/,
  )
  assert.equal(read(), original)

  const abandoned = await open()
  await abandoned.apply(planSshBlock(original, file, publicKey, 'bottom'))
  await abandoned.close()
  assert.equal(read(), original)

  const lock = join(homeSsh, '.authorized_keys.lock')
  mkdirSync(lock)
  const originalFile = join(lock, 'original')
  const checkLock = async (detail: string) => {
    await assert.rejects(openKeySession(target, undefined, 5, 1), (error: Error) => {
      assert.ok(error.message.includes(lock))
      assert.doesNotMatch(error.message, /mkdir:/)
      assert.ok(error.message.includes(detail))
      assert.match(error.message, /Check that no SSH key write is running before removing the lock/)
      return true
    })
    assert.ok(existsSync(lock))
    assert.equal(read(), original)
  }
  await checkLock('fresh lock without an original file')
  writeFileSync(originalFile, original)
  await checkLock('original file inside holds the previous bytes')
  assert.equal(readFileSync(originalFile, 'latin1'), original)
  rmSync(lock, { recursive: true })

  const expiring = await openKeySession(target, undefined, 1)
  await expiring.apply(planSshBlock(original, file, publicKey, 'bottom'))
  await assert.rejects(openKeySession(target, undefined, 5, 0), /locked/)
  await Bun.sleep(1500)
  assert.equal(read(), original)
  await expiring.close()

  const first = await open()
  const unmanagedEdit = `${original}# first writer\n`
  await first.apply(unmanagedEdit)
  const secondPending = open()
  await Bun.sleep(1100)
  await first.finish('commit')
  await first.close()
  const second = await secondPending
  assert.equal(second.original, unmanagedEdit)
  await second.apply(planSshBlock(second.original, file, publicKey, 'bottom'))
  await second.finish('commit')
  await second.close()
  assert.equal(read(), planSshBlock(unmanagedEdit, file, publicKey, 'bottom'))

  chmodSync(homeSsh, 0o500)
  try {
    const start = performance.now()
    await assert.rejects(open(), /mkdir:.*Permission denied/)
    assert.ok(performance.now() - start < 5000, 'permission failures must not wait on the lock')
  } finally {
    chmodSync(homeSsh, 0o700)
  }

  const changed = await open()
  writeFileSync(file, '# concurrent edit\n')
  await assert.rejects(changed.apply('new bytes'), /changed/)
  await changed.close()
  assert.equal(read(), '# concurrent edit\n')

  const relocatedSsh = join(home, 'relocated-ssh')
  renameSync(homeSsh, relocatedSsh)
  symlinkSync(relocatedSsh, homeSsh)
  await assert.rejects(open(), (error: Error) => {
    assert.ok(error.message.includes(`${homeSsh} is a symlink`))
    assert.doesNotMatch(error.message, /--via/)
    return true
  })
  assert.ok(!existsSync(lock))
  rmSync(homeSsh)
  renameSync(relocatedSsh, homeSsh)

  const replaced = await open()
  rmSync(file)
  symlinkSync(bootstrap, file)
  await assert.rejects(replaced.apply('new bytes'), (error: Error) => {
    assert.ok(error.message.includes(`unsafe authorized_keys file: ${file}`))
    assert.doesNotMatch(error.message, /--via/)
    return true
  })
  await replaced.close()
  assert.equal(readFileSync(bootstrap, 'utf8'), `${publicKey}\n`)

  rmSync(file)
  symlinkSync(bootstrap, file)
  // Authenticate as the fixture account but ask the actual transaction script for another user.
  const knownHosts = join(root, 'known_hosts')
  writeFileSync(knownHosts, `managed-key-write ${hostKey}\n`, { mode: 0o600 })
  const wrongUser = startBoundedSync(
    [
      ...pinnedSshArgs({ target, knownHosts, identity }),
      `sh -c ${shellQuote(keyFileScript)} sh ${shellQuote(`${account}-wrong`)} 5 ${PLATFORM_SLUG} 0`,
    ],
    { budget: 'setup-command' },
  )
  assert.equal(wrongUser.exitCode, 1, wrongUser.stderr)
  assert.match(wrongUser.stderr, /SSH login does not match requested user/)
  assert.equal(wrongUser.stdout, '')
  assert.ok(!existsSync(lock))
  await assert.rejects(open(), /unsafe/)
  assert.equal(readFileSync(bootstrap, 'utf8'), `${publicKey}\n`)
  rmSync(file)
  await assert.rejects(
    transactKeyBlock({ ...input, record: async () => ({ outcome: 'absent' }) }),
    /restored/,
  )
  assert.ok(!existsSync(file))
  await transactKeyBlock(input)
  assert.equal(statSync(file).mode & 0o777, 0o600)

  const installed = planSshBlock(original, file, publicKey, 'bottom')
  writeFileSync(file, installed)
  chmodSync(file, 0o600)
  rmSync(bootstrap)
  const remove = {
    ...input,
    body: null,
    verify: async () => assert.equal(await probeKeyLogin(target), 'denied'),
  }

  const beforeMarker = await open()
  assert.equal(await beforeMarker.apply(original), original)
  await remove.verify()
  await beforeMarker.close()
  assert.equal(read(), installed)
  await verify()

  const afterMarker = await open()
  assert.equal(await afterMarker.apply(original), original)
  await remove.verify()
  await afterMarker.retainRemoval()
  await afterMarker.close()
  assert.equal(read(), original)
  await remove.verify()
  await assert.rejects(
    open(),
    (error: unknown) =>
      error instanceof KeyConnectionError &&
      error.kind === 'key-refused' &&
      /use --via/.test(error.message),
  )

  writeFileSync(file, installed)
  await assert.rejects(
    transactKeyBlock({ ...remove, record: async () => ({ outcome: 'absent' }) }),
    /restored/,
  )
  assert.equal(read(), installed)
  await verify()

  await transactKeyBlock(remove)
  assert.equal(read(), original)
  console.log('Real loopback SSH key transaction checks passed')
  await proveRetiredKey({ root, home, target, keptIdentity: identity, keptKey: publicKey })
  console.log('Real loopback SSH refused a retired key and accepted the retained key')
  await proveForwardingKey({ sshd, root, config, hostKey, account })
  console.log('Real loopback SSH tunnel forwarding restrictions passed')
} finally {
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  server?.kill()
  await server?.exited
  rmSync(root, { recursive: true, force: true })
}
