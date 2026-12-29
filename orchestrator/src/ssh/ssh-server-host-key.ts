// concern: initial trust in a server SSH host key
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline/promises'
import { startBounded } from '../../../shared/bounded-process.ts'
import { type SshAddress, sshPublicKeyWithoutLabel } from '../../../shared/ssh-host-entry.ts'

export async function confirmSshHostKey(
  address: SshAddress,
  supplied: string | undefined,
  show: (line: string) => void,
): Promise<string> {
  const result = await startBounded(
    ['ssh-keyscan', '-T', '10', '-t', 'ed25519', '-p', String(address.port), address.host],
    { budget: 'setup-command' },
  )
  const keys = new Set(
    result.stdout.split('\n').flatMap((line) => {
      const key = sshPublicKeyWithoutLabel(line.trim().split(/\s+/).slice(1, 3).join(' '))
      return key ? [key] : []
    }),
  )
  const key = keys.values().next().value
  if (result.exitCode !== 0 || keys.size !== 1 || !key)
    throw new Error('could not read exactly one ed25519 host key; verify the SSH address and retry')
  const fingerprint =
    'SHA256:' +
    createHash('sha256')
      .update(Buffer.from(key.split(' ')[1]!, 'base64'))
      .digest('base64')
      .replace(/=+$/, '')
  show(`SSH host key for ${address.host} port ${address.port} is ${fingerprint}`)
  if (supplied === fingerprint) return key
  if (supplied !== undefined || !process.stdin.isTTY || !process.stderr.isTTY)
    throw new Error(
      'SSH host key not confirmed; pass the independently verified fingerprint with --host-key',
    )
  const prompt = createInterface({ input: process.stdin, output: process.stderr })
  try {
    if ((await prompt.question('Accept this SSH host key? [yes/no] ')) === 'yes') return key
  } finally {
    prompt.close()
  }
  throw new Error('SSH host key not confirmed; verify the fingerprint and retry')
}
