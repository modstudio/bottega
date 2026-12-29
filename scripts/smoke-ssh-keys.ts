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
import { planSshBlock } from '../orchestrator/src/ssh/ssh-render.ts'
import { confirmSshHostKey } from '../orchestrator/src/ssh/ssh-server-host-key.ts'
import { startBoundedSync, startParentBound } from '../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../shared/brand.ts'
import { shellQuote } from '../shared/shell-quote.ts'

function run(argv: string[]) {
  const result = startBoundedSync(argv, { budget: 'setup-command' })
  assert.equal(result.exitCode, 0, result.stderr)
}

const sshd = Bun.which('sshd') ?? '/usr/sbin/sshd'
assert.ok(existsSync(sshd), 'Install OpenSSH sshd before running this smoke test')
const root = mkdtempSync(join(tmpdir(), 'ssh-key-smoke-'))
const previousHome = process.env.HOME
const account = userInfo().username
let server: Bun.Subprocess | undefined
try {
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
  const listener = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: { data() {} },
  })
  const port = listener.port
  listener.stop(true)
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
    await assert.rejects(open(), (error: Error) => {
      assert.ok(error.message.includes(lock))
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
  await assert.rejects(open(), /locked/)
  await Bun.sleep(1500)
  assert.equal(read(), original)
  await expiring.close()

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
      `sh -c ${shellQuote(keyFileScript)} sh ${shellQuote(`${account}-wrong`)} 5 ${PLATFORM_SLUG}`,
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
} finally {
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  server?.kill()
  await server?.exited
  rmSync(root, { recursive: true, force: true })
}
