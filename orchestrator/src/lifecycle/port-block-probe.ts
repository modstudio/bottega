// concern: lifecycle port bind probe
/** OS adapter proving a port can listen on loopback and wildcard IPv4. */

function canListen(hostname: '127.0.0.1' | '0.0.0.0', port: number): boolean {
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
  } catch {
    return false
  }
}

export function portPassesBindProbe(port: number): boolean {
  return canListen('127.0.0.1', port) && canListen('0.0.0.0', port)
}
