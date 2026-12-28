// concern: SSH network provider policy
/** Pure parsing and provider selection; command execution belongs to the adapter. */

import type { SshAddress } from './ssh-entry.ts'

const SAFE_NETWORK = /^[a-z0-9][a-z0-9_-]*$/
const SAFE_HOST = /^(?!-)[A-Za-z0-9][A-Za-z0-9._:-]*$/

export function parseDeclaredSshAddresses(value: string): SshAddress[] {
  if (!value.trim()) return []
  return value.split(',').map((declaration) => {
    const separator = declaration.indexOf('=')
    if (separator < 1) throw new Error(`invalid SSH address declaration: ${declaration}`)
    const network = declaration.slice(0, separator)
    const target = declaration.slice(separator + 1)
    if (!SAFE_NETWORK.test(network)) throw new Error(`invalid SSH network: ${network}`)
    const bracket = /^\[([^\]]+)](?::([0-9]+))?$/.exec(target)
    const plain = /^(.*?)(?::([0-9]+))?$/.exec(target)
    const host = bracket?.[1] ?? plain?.[1] ?? ''
    const portText = bracket?.[2] ?? plain?.[2]
    const port = portText ? Number(portText) : 22
    if (!SAFE_HOST.test(host) || /[\s'"`$\\;,|&<>*?!()[\]{}]/.test(host)) {
      throw new Error(`invalid SSH host: ${host}`)
    }
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error(`invalid SSH port: ${portText}`)
    }
    return { network, host, port }
  })
}

export function providerAddress(
  provider: '' | 'tailscale',
  address: string | null,
): SshAddress | null {
  if (!provider) return null
  if (!address) throw new Error(`machine.network.provider ${provider} did not provide an address`)
  return { network: provider, host: address, port: 22 }
}
