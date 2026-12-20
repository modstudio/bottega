import { expect, test } from 'bun:test'
import { portPassesBindProbe } from './port-block-probe.ts'

function ipv6LoopbackAvailable(): boolean {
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

test.skipIf(!ipv6LoopbackAvailable())(
  'an IPv6 loopback listener blocks its port (skipped when ::1 is unavailable)',
  () => {
    const listener = Bun.listen({ hostname: '::1', port: 0, socket: { data() {} } })
    try {
      expect(portPassesBindProbe(listener.port)).toBe(false)
    } finally {
      listener.stop(true)
    }
  },
)
