import { expect, test } from 'bun:test'
import { ipv6LoopbackAvailable } from './ipv6-loopback.fixture.ts'
import { portPassesBindProbe } from './port-block-probe.ts'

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
