// concern: lifecycle port bind probe
/** OS adapter proving a port can listen on IPv4 and IPv6 loopback and wildcard IPv4. */

type ProbeHostname = '127.0.0.1' | '0.0.0.0' | '::1'

function canListen(hostname: ProbeHostname, port: number): boolean {
  try {
    const listener = Bun.listen({
      hostname,
      port,
      socket: {
        data() {},
      },
    })
    listener.stop(true)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (hostname === '::1' && (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT')) return true
    return false
  }
}

export function portPassesBindProbe(port: number): boolean {
  return canListen('127.0.0.1', port) && canListen('0.0.0.0', port) && canListen('::1', port)
}
