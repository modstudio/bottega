import { expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type PacDependencies,
  reconcileAutomaticProxy,
  reconcilePacAgent,
  tunnelPacResponse,
} from './ssh-tunnel-pac.ts'
import { TUNNEL_PAC_URL } from './ssh-tunnels-policy.ts'

test('PAC responder serves only proxy.pac and reads its current contents', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tunnel-pac-'))
  const path = join(root, 'proxy.pac')
  try {
    writeFileSync(path, 'first')
    const first = await tunnelPacResponse(path, new Request('http://127.0.0.1/proxy.pac'))
    expect(first.status).toBe(200)
    expect(first.headers.get('content-type')).toBe('application/x-ns-proxy-autoconfig')
    expect(await first.text()).toBe('first')

    writeFileSync(path, 'second')
    expect(
      await (await tunnelPacResponse(path, new Request('http://127.0.0.1/proxy.pac'))).text(),
    ).toBe('second')
    expect((await tunnelPacResponse(path, new Request('http://127.0.0.1/other'))).status).toBe(404)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('PAC agent installation refuses an occupied port and names its holder', async () => {
  const deps: PacDependencies = {
    platform: 'linux',
    stateRoot: '/state',
    systemdDirectory: '/systemd',
    launchdDirectory: '/launchd',
    uid: 501,
    which: (name) => `/usr/bin/${name}`,
    loaded: () => false,
    platformArgv: [`/bin/${PLATFORM_SLUG}`],
    run: (argv) =>
      argv[0]?.endsWith('/lsof')
        ? {
            exitCode: 0,
            stdout:
              'COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\notherd 42 user 1u IPv4 0 0t0 TCP 127.0.0.1:1090 (LISTEN)\n',
            stderr: '',
          }
        : { exitCode: 0, stdout: '', stderr: '' },
  }
  await expect(reconcilePacAgent(true, deps)).rejects.toThrow('held by otherd 42 user')
})

test('macOS proxy reconciliation sets owned services, skips disabled services, and preserves others', async () => {
  const commands: string[][] = []
  const deps: PacDependencies = {
    platform: 'darwin',
    stateRoot: '/state',
    systemdDirectory: '/systemd',
    launchdDirectory: '/launchd',
    uid: 501,
    which: (name) => `/usr/bin/${name}`,
    loaded: () => false,
    platformArgv: [`/bin/${PLATFORM_SLUG}`],
    run: (argv) => {
      commands.push(argv)
      if (argv.includes('-listallnetworkservices'))
        return {
          exitCode: 0,
          stdout: 'An asterisk denotes disabled services.\nEthernet\n*Wi-Fi\nVPN\n',
          stderr: '',
        }
      if (argv.includes('-getautoproxyurl')) {
        const service = argv.at(-1)
        return {
          exitCode: 0,
          stdout:
            service === 'Ethernet'
              ? 'URL: file:///state/proxy.pac\nEnabled: Yes\n'
              : 'URL: https://other.example/pac\nEnabled: Yes\n',
          stderr: '',
        }
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    },
  }
  const result = await reconcileAutomaticProxy(true, deps)
  expect(result.set).toEqual(['Ethernet'])
  expect(result.left).toEqual([{ kind: 'leave', name: 'VPN', url: 'https://other.example/pac' }])
  expect(commands).toContainEqual([
    '/usr/bin/networksetup',
    '-setautoproxyurl',
    'Ethernet',
    TUNNEL_PAC_URL,
  ])
  expect(commands.some((argv) => argv.includes('Wi-Fi'))).toBe(false)
  expect(commands.some((argv) => argv.includes('VPN') && argv.includes('-setautoproxyurl'))).toBe(
    false,
  )
})
