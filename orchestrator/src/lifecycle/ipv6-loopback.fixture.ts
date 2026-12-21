export function ipv6LoopbackAvailable(): boolean {
  try {
    const listener = Bun.listen({ hostname: '::1', port: 0, socket: { data() {} } })
    listener.stop(true)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT') return false
    throw error
  }
}
