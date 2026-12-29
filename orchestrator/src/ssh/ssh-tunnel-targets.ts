// concern: signed SSH tunnel target selection

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { SerializedSshHostEntry } from '../../../shared/ssh-host-entry.ts'
import {
  type InstalledTunnelArtifact,
  isLegacyTunnel,
  type NamedSshTunnel,
  type NamedTunnelTarget,
  namedTunnelRefusal,
  namedTunnelUnitName,
  type SshTunnel,
  type TunnelDeclaration,
  tunnelDeclarationText,
} from '../setup/ssh-tunnels-policy.ts'
import { addressFor, allowed, orderedLogins } from './ssh-render.ts'

export function resolveNamedTunnelTargets(
  declarations: readonly NamedSshTunnel[],
  entries: readonly SerializedSshHostEntry[],
  recordedIds: ReadonlyMap<string, string>,
  machineId: string,
): NamedTunnelTarget[] {
  const own = entries.find((entry) => entry.machineId === machineId)
  if (!own) throw new Error('this machine has no accepted SSH host entry; retry machine update')
  const networks = new Set(own.addresses.map(({ network }) => network))
  return declarations.map((declaration) => {
    const text = tunnelDeclarationText(declaration)
    const host =
      entries.find(({ name }) => name === declaration.name) ??
      entries.find(({ id }) => id === recordedIds.get(text))
    if (!host) throw namedTunnelRefusal(text, 'has no accepted SSH host')
    if (!host.machineId) throw namedTunnelRefusal(text, `targets server ${host.name}`)
    if (host.machineId === machineId) throw namedTunnelRefusal(text, 'targets this machine')
    const login = orderedLogins(host.logins).find(
      (login) => login.kind === PLATFORM_SLUG && allowed(login, machineId),
    )
    if (!login)
      throw namedTunnelRefusal(text, `has no allowed ${PLATFORM_SLUG} login on ${host.name}`)
    const address = addressFor(host, networks)
    if (!address)
      throw namedTunnelRefusal(text, `has no shared network or public address for ${host.name}`)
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
  legacy: readonly SshTunnel[],
  targets: readonly NamedTunnelTarget[],
): Array<{ name: string; socksPort: number }> {
  const routes = new Map(
    legacy.map(({ alias, name, socksPort }) => [
      name,
      { name, socksPort, source: `${alias}=${name}:${socksPort}` },
    ]),
  )
  for (const { declaration, currentName } of targets) {
    if (declaration.kind !== 'browser') continue
    const source = tunnelDeclarationText(declaration)
    const existing = routes.get(currentName)
    if (existing)
      throw namedTunnelRefusal(
        source,
        `and ${existing.source} both route browser traffic to ${currentName}`,
      )
    routes.set(currentName, { name: currentName, socksPort: declaration.localPort, source })
  }
  return [...routes.values()]
}

export function legacyCollisions(
  named: readonly NamedSshTunnel[],
  installed: readonly InstalledTunnelArtifact[],
) {
  return named.flatMap((declaration) =>
    installed
      .filter(
        (unit) =>
          !unit.named &&
          (unit.name === namedTunnelUnitName(declaration) ||
            unit.socksPort === declaration.localPort),
      )
      .map((unit) => ({ declaration, unit })),
  )
}

export function namedIds(
  declarations: readonly NamedSshTunnel[],
  installed: readonly InstalledTunnelArtifact[],
) {
  const ids = new Map<string, string>()
  for (const declaration of declarations) {
    const marker = installed.find(({ name }) => name === namedTunnelUnitName(declaration))?.named
    if (marker?.declaration === tunnelDeclarationText(declaration))
      ids.set(marker.declaration, marker.entryId)
  }
  return ids
}

export function namedRemovals(
  declarations: readonly TunnelDeclaration[],
  installed: readonly InstalledTunnelArtifact[],
): string[] {
  const names = new Set(
    declarations.map((tunnel) =>
      isLegacyTunnel(tunnel) ? tunnel.name : namedTunnelUnitName(tunnel),
    ),
  )
  return installed.filter((unit) => unit.named && !names.has(unit.name)).map(({ name }) => name)
}
