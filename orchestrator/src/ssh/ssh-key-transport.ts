// concern: pinned OpenSSH connections for SSH key-list management
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startParentBound } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal } from '../../../shared/refusal.ts'
import { shellQuote } from '../../../shared/shell-quote.ts'
import type { SshAddress } from '../../../shared/ssh-host-entry.ts'
import { RefusalError } from '../refusal-error.ts'
import { machineSshKey } from './ssh-file-layout.ts'
import { keyFileScript, keyLockWaitSeconds } from './ssh-key-session.ts'

export type KeyTarget = { address: SshAddress; user: string; hostKey: string }
const transactionSeconds = 120

export class KeyConnectionError extends Error {
  readonly kind: 'key-refused' | 'unreachable' | 'host-key'

  constructor(kind: KeyConnectionError['kind'], message: string) {
    super(message)
    this.kind = kind
  }
}

function keyRefused(code: number, stderr: string): boolean {
  return code === 255 && /Permission denied \([\w,-]+\)\.\s*$/.test(stderr)
}

function connectionError(code: number, stderr: string, message: string): Error {
  if (code !== 255) return new Error(message)
  if (/^Host key verification failed\.$/m.test(stderr))
    return new KeyConnectionError('host-key', message)
  if (
    /^ssh: (?:connect to host .*: (?:Connection refused|Operation timed out|Connection timed out|No route to host|Host is down|Network is unreachable)|Could not resolve hostname .*)$/m.test(
      stderr,
    )
  )
    return new KeyConnectionError('unreachable', message)
  return new Error(message)
}

export function pinnedSshArgs(input: {
  target: KeyTarget
  knownHosts: string
  identity: string
  via?: string
}): string[] {
  const { address, user } = input.target
  const options = [
    `HostName=${address.host}`,
    `Port=${address.port}`,
    'HostKeyAlias=managed-key-write',
    `UserKnownHostsFile=${JSON.stringify(input.knownHosts)}`,
    'GlobalKnownHostsFile=/dev/null',
    'KnownHostsCommand=none',
    'VerifyHostKeyDNS=no',
    'CheckHostIP=no',
    'StrictHostKeyChecking=yes',
    'UpdateHostKeys=no',
    'HostKeyAlgorithms=ssh-ed25519',
    'ConnectTimeout=10',
    'ControlMaster=no',
    'ControlPath=none',
    'ProxyCommand=none',
    'ProxyJump=none',
    'PermitLocalCommand=no',
    'RemoteCommand=none',
    'SessionType=default',
    'StdinNull=no',
    'ForkAfterAuthentication=no',
    'ClearAllForwardings=yes',
    'ForwardAgent=no',
    'ForwardX11=no',
    'ServerAliveInterval=5',
    'ServerAliveCountMax=2',
  ]
  if (!input.via)
    options.push(
      'BatchMode=yes',
      'IdentitiesOnly=yes',
      'CertificateFile=none',
      'IdentityAgent=none',
      'PreferredAuthentications=publickey',
    )
  return [
    'ssh',
    '-T',
    ...(!input.via ? ['-F', '/dev/null', '-i', input.identity] : []),
    ...options.flatMap((value) => ['-o', value]),
    '--',
    input.via ?? `${user}@${address.host}`,
  ]
}

function openPinned(target: KeyTarget, command: string, via?: string, timeout = 20_000) {
  if (!process.env.HOME) throw new Error('HOME is unset; set HOME before writing SSH keys')
  const dir = mkdtempSync(join(tmpdir(), 'ssh-key-write-'))
  const knownHosts = join(dir, 'known_hosts')
  try {
    writeFileSync(knownHosts, `managed-key-write ${target.hostKey}\n`, { mode: 0o600 })
    const child = startParentBound(
      [
        ...pinnedSshArgs({
          target,
          via,
          knownHosts,
          identity: join(process.env.HOME, '.ssh', machineSshKey),
        }),
        command,
      ],
      { name: 'pinned SSH key write', env: { ...process.env, LC_ALL: 'C' } },
    )
    const timer = setTimeout(() => child.kill(), timeout)
    void child.exited.finally(() => {
      clearTimeout(timer)
      rmSync(dir, { recursive: true, force: true })
    })
    return child
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
}

export async function probeKeyLogin(target: KeyTarget): Promise<'accepted' | 'denied'> {
  const marker = 'ssh-key-login-verified'
  const command = `[ "$(id -un)" = ${shellQuote(target.user)} ] && printf '%s\\n' ${marker}`
  const child = openPinned(target, command)
  child.stdin.end()
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (code === 0 && out.trim() === marker) return 'accepted'
  if (!out && keyRefused(code, err)) return 'denied'
  throw connectionError(
    code,
    err,
    `SSH login check failed for ${target.user}: ${err.trim() || `exit ${code}`}`,
  )
}

export async function verifyWriteLogin(target: KeyTarget, via?: string): Promise<void> {
  if (!via) {
    if ((await probeKeyLogin(target)) === 'accepted') return
    throw new KeyConnectionError('key-refused', 'machine key refused')
  }
  const command = `[ "$(id -un)" = ${shellQuote(target.user)} ]`
  const child = openPinned(target, command, via)
  child.stdin.end()
  const [code, , err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (code !== 0)
    throw connectionError(
      code,
      err,
      `SSH could not verify --via login as ${target.user}: ${err.trim() || `exit ${code}`}`,
    )
}

async function* lines(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let part = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      part += decoder.decode(value, { stream: true })
      let split = part.indexOf('\n')
      while (split >= 0) {
        yield part.slice(0, split)
        part = part.slice(split + 1)
        split = part.indexOf('\n')
      }
    }
  } finally {
    reader.releaseLock()
  }
}

export async function openKeySession(
  target: KeyTarget,
  via?: string,
  deadlineSeconds = transactionSeconds,
  lockWaitSeconds = keyLockWaitSeconds,
) {
  const command = [
    'sh',
    '-c',
    shellQuote(keyFileScript),
    'sh',
    shellQuote(target.user),
    String(deadlineSeconds),
    PLATFORM_SLUG,
    String(lockWaitSeconds),
  ].join(' ')
  const child = openPinned(target, command, via, (deadlineSeconds + lockWaitSeconds + 5) * 1000)
  const output = lines(child.stdout)
  const stderr = new Response(child.stderr).text()
  let receivedOutput = false
  async function line(): Promise<string> {
    const item = await output.next()
    if (item.done) {
      const [code, err] = await Promise.all([child.exited, stderr])
      const message = `SSH key session closed: ${err.trim() || 'no response'}`
      if (receivedOutput) throw new Error(message)
      if (!via && keyRefused(code, err))
        throw new KeyConnectionError(
          'key-refused',
          `${message}; use --via with the same remote user`,
        )
      throw connectionError(code, err, message)
    }
    receivedOutput = true
    return item.value
  }
  async function readBytes(frame: string) {
    if ((await line()) !== frame) throw new Error('unexpected SSH key transaction response')
    const value = await line()
    const bytes = Buffer.from(value, 'base64')
    if (bytes.toString('base64') !== value) throw new Error('invalid SSH key transaction bytes')
    return bytes.toString('latin1')
  }
  try {
    const original = await readBytes('snapshot')
    return {
      original,
      async apply(next: string) {
        child.stdin.write(`apply\n${Buffer.from(next, 'latin1').toString('base64')}\n`)
        await child.stdin.flush()
        return readBytes('applied')
      },
      async retainRemoval() {
        child.stdin.write('retain-removal\n')
        await child.stdin.flush()
        if ((await line()) !== 'removal-retained')
          throw new Error('SSH key session did not acknowledge the removal phase')
      },
      async finish(decision: 'commit' | 'restore') {
        child.stdin.write(`${decision}\n`)
        await child.stdin.flush()
        child.stdin.end()
        if ((await child.exited) !== 0)
          throw new RefusalError(
            refusal(
              'ssh.key-transaction.outcome-unknown',
              `SSH key transaction outcome requires inspection: ${(await stderr).trim()}`,
              {
                kind: 'edit',
                text: 'inspect the remote authorized_keys file and retry the SSH command',
              },
            ),
          )
      },
      async close() {
        child.stdin.end()
        await output.return(undefined)
        await child.exited
      },
    }
  } catch (error) {
    child.stdin.end()
    await output.return(undefined)
    await child.exited
    throw error
  }
}
