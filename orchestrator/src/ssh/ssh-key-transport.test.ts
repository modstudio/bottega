import { expect, test } from 'bun:test'
import { pinnedSshArgs } from './ssh-key-transport.ts'

test.each([undefined, 'operator@configured-alias'])(
  'pins the address, port and key even via %s',
  (via) => {
    const argv = pinnedSshArgs({
      target: {
        address: { network: 'public', host: '192.0.2.5', port: 2200 },
        user: 'operator',
        hostKey: 'ssh-ed25519 AAAA',
      },
      via,
      knownHosts: '/test/known_hosts',
      identity: '/test/identity',
    })
    expect(argv).toContain('HostName=192.0.2.5')
    expect(argv).toContain('Port=2200')
    expect(argv).toContain('StrictHostKeyChecking=yes')
    expect(argv).toContain('HostKeyAlgorithms=ssh-ed25519')
    expect(argv).toContain('UserKnownHostsFile="/test/known_hosts"')
    expect(argv).toContain('ControlPath=none')
    expect(argv).toContain('RemoteCommand=none')
    expect(argv).toContain('StdinNull=no')
    if (via) {
      expect(argv.at(-1)).toBe(via)
      expect(argv).not.toContain('-F')
    } else {
      expect(argv[argv.indexOf('-F') + 1]).toBe('/dev/null')
      expect(argv[argv.indexOf('-i') + 1]).toBe('/test/identity')
      expect(argv).toContain('IdentitiesOnly=yes')
      expect(argv).toContain('CertificateFile=none')
      expect(argv).toContain('IdentityAgent=none')
      expect(argv).toContain('BatchMode=yes')
      expect(argv).toContain('ConnectTimeout=10')
    }
  },
)
