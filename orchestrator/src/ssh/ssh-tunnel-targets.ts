// concern: signed SSH tunnel target selection

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { SerializedSshHostEntry } from '../../../shared/ssh-host-entry.ts'
import {
  type TunnelDeclaration,
  type TunnelTarget,
  tunnelDeclarationRefusal,
  tunnelDeclarationText,
} from '../setup/ssh-tunnels-policy.ts'
import { addressFor, allowed, orderedLogins } from './ssh-render.ts'

/** The host a declaration names now, or the one it named when its unit was written. */
export function tunnelHost<T extends { id: string; name: string }>(
  declaration: TunnelDeclaration,
  entries: readonly T[],
  recordedIds: ReadonlyMap<string, string>,
): T | undefined {
  const recorded = recordedIds.get(tunnelDeclarationText(declaration))
  return (
    entries.find(({ name }) => name === declaration.name) ??
    entries.find(({ id }) => id === recorded)
  )
}

export function resolveTunnelTargets(
  declarations: readonly TunnelDeclaration[],
  entries: readonly SerializedSshHostEntry[],
  recordedIds: ReadonlyMap<string, string>,
  machineId: string,
): TunnelTarget[] {
  const own = entries.find((entry) => entry.machineId === machineId)
  if (!own)
    throw new Error(
      'this machine has no accepted SSH host entry; publish it with machine update, then retry machine setup apply',
    )
  const networks = new Set(own.addresses.map(({ network }) => network))
  return declarations.map((declaration) => {
    const text = tunnelDeclarationText(declaration)
    const host = tunnelHost(declaration, entries, recordedIds)
    if (!host) throw tunnelDeclarationRefusal(text, 'has no accepted SSH host')
    if (!host.machineId) throw tunnelDeclarationRefusal(text, `targets server ${host.name}`)
    if (host.machineId === machineId) throw tunnelDeclarationRefusal(text, 'targets this machine')
    const login = orderedLogins(host.logins).find(
      (login) => login.kind === PLATFORM_SLUG && allowed(login, machineId),
    )
    if (!login)
      throw tunnelDeclarationRefusal(text, `has no allowed ${PLATFORM_SLUG} login on ${host.name}`)
    const address = addressFor(host, networks)
    if (!address)
      throw tunnelDeclarationRefusal(
        text,
        `has no shared network or public address for ${host.name}`,
      )
    return {
      declaration,
      entryId: host.id,
      currentName: host.name,
      user: login.user,
      hostname: address.host,
      sshPort: address.port,
    }
  })
}

export function tunnelBrowserRoutes(
  targets: readonly TunnelTarget[],
): Array<{ name: string; socksPort: number }> {
  const routes = new Map<string, { name: string; socksPort: number; source: string }>()
  for (const { declaration, currentName } of targets) {
    if (declaration.kind !== 'browser') continue
    const source = tunnelDeclarationText(declaration)
    const existing = routes.get(currentName)
    if (existing)
      throw tunnelDeclarationRefusal(
        source,
        `and ${existing.source} both route browser traffic to ${currentName}`,
      )
    routes.set(currentName, { name: currentName, socksPort: declaration.localPort, source })
  }
  return [...routes.values()]
}
