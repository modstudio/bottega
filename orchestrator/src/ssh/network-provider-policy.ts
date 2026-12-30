// concern: SSH network provider policy
/** Pure parsing and provider selection; command execution belongs to the adapter. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { NetworkProvider } from '../../../shared/machine-config.ts'
import { type SshAddress, sshAddressSchema } from '../../../shared/ssh-host-entry.ts'

const EXPECTED_ADDRESS = '<network>=<host>[:<port>] or <network>=[<IPv6>][:<port>]'

function invalidAddress(declaration: string): Error {
  return new Error(
    `invalid SSH address declaration ${JSON.stringify(declaration)}: expected ${EXPECTED_ADDRESS}`,
  )
}

export function parseDeclaredSshAddresses(value: string): SshAddress[] {
  if (!value.trim()) return []
  return value.split(',').map((rawDeclaration) => {
    const declaration = rawDeclaration.trim()
    const separator = declaration.indexOf('=')
    if (separator < 1) throw invalidAddress(declaration)
    const network = declaration.slice(0, separator)
    const target = declaration.slice(separator + 1)
    const bracket = /^\[([^\]]+)](?::([0-9]+))?$/.exec(target)
    if (target.startsWith('[') && !bracket) throw invalidAddress(declaration)
    if (!bracket && (target.match(/:/g)?.length ?? 0) > 1) {
      throw new Error(
        `invalid SSH address declaration ${JSON.stringify(declaration)}: IPv6 addresses must use brackets, for example ${network}=[fe80::1] or ${network}=[fe80::1]:22`,
      )
    }
    const plain = bracket ? null : /^([^:]+)(?::([0-9]+))?$/.exec(target)
    if (!bracket && !plain) throw invalidAddress(declaration)
    const host = bracket?.[1] ?? plain?.[1] ?? ''
    const portText = bracket?.[2] ?? plain?.[2]
    const port = portText ? Number(portText) : 22
    const parsed = sshAddressSchema.safeParse({ network, host, port })
    if (!parsed.success) throw invalidAddress(declaration)
    return parsed.data
  })
}

export function formatDeclaredSshAddress({ network, host, port }: SshAddress): string {
  return `${network}=${host.includes(':') ? `[${host}]` : host}:${port}`
}

export function providerAddress(
  provider: NetworkProvider,
  address: string | null,
): SshAddress | null {
  if (!provider) return null
  if (!address) {
    throw new Error(
      `machine.network.provider ${provider} ran but returned no address; get ${provider} reporting an address, or clear the provider with ${PLATFORM_SLUG} config set --machine machine.network.provider ''`,
    )
  }
  return { network: provider, host: address, port: 22 }
}
