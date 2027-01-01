import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { processTableSnapshot } from '../resources/process-inventory.ts'
import { ancestorChain } from '../resources/session-process-anchoring.ts'
import { treeServiceLinuxParent, treeServiceLinuxWrapper } from './tree-service-linux-wrapper.ts'

test.each([0, 1, 2])('wrapper renders %i relay addresses', (count) => {
  const ports = Array.from({ length: count }, (_, index) => ({ port: 3000 + index, fd: 3 + index }))
  const text = treeServiceLinuxWrapper({
    argv: ['serve'],
    ports,
    readiness: { port: 3000 },
    marker: '/logs/web.ready',
  })
  expect(Array.from(text.match(/ACCEPT-FD:\d+,fork/g) ?? [])).toEqual(
    ports.map(({ fd }) => `ACCEPT-FD:${fd},fork`),
  )
  expect(text).toContain("for address in 127.0.0.1 '[::1]'")
})

test('exec readiness quotes arguments, cwd and marker as literal shell words', () => {
  const text = treeServiceLinuxWrapper({
    argv: ['serve', '', '$(wrong)'],
    ports: [],
    readiness: { argv: ['probe', "it's ready"], cwd: '/tree/build dir' },
    marker: '/logs/$web ready',
  })
  expect(text).toContain("serve '' '$(wrong)'")
  expect(text).toContain(`(cd '/tree/build dir' && probe 'it'"'"'s ready')`)
  expect(text).toContain(": > '/logs/$web ready'")
  expect(text).not.toContain('socat')
})

test('the Linux parent waits and forwards the child exit code', async () => {
  const child = Bun.spawn(treeServiceLinuxParent(['sh', '-c', 'exit "$1"', 'sh', '42']))
  expect(await child.exited).toBe(42)
})

async function until<T>(observe: () => T | undefined): Promise<T> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = observe()
    if (value !== undefined) return value
    await Bun.sleep(20)
  }
  throw new Error('condition did not become true')
}

function listen() {
  return Bun.listen({ hostname: '127.0.0.1', port: 0, exclusive: true, socket: { data() {} } })
}

function listenerFd(listener: ReturnType<typeof listen>): number {
  return (listener as ReturnType<typeof listen> & { fd: number }).fd
}

function relayProcesses(wrapperPid: number) {
  const snapshot = processTableSnapshot()
  if (snapshot.error) throw new Error(snapshot.error)
  return snapshot.facts.filter(
    (fact) =>
      fact.command.startsWith('socat -d0 ACCEPT-FD:') &&
      ancestorChain(fact.pid, snapshot.facts).includes(wrapperPid),
  )
}

function expectListenerReleased(port: number) {
  using released = Bun.listen({
    hostname: '127.0.0.1',
    port,
    exclusive: true,
    socket: { data() {} },
  })
  expect(released.port).toBe(port)
}

function stopRelayGroups(groups: ReadonlySet<number>) {
  for (const pgid of groups) {
    try {
      process.kill(-pgid, 'SIGKILL')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
}

function expectRelayDescriptorIsolation(
  relays: ReturnType<typeof relayProcesses>,
  hostSockets: string[],
) {
  for (const [index, ownSocket] of hostSockets.entries()) {
    const relay = relays.find(({ command }) => command.includes(`ACCEPT-FD:${index + 3},fork`))!
    const directory = `/proc/${relay.pid}/fd`
    const inherited = readdirSync(directory).map((fd) => readlinkSync(join(directory, fd)))
    expect(inherited).toContain(ownSocket)
    expect(inherited).not.toContain(hostSockets[1 - index]!)
  }
}

async function responseAt(port: number): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}`, {
    signal: AbortSignal.timeout(1000),
    keepalive: false,
  })
  return response.text()
}

function spawnWrapper(
  ports: { port: number; fd: number }[],
  descriptors: number[],
  marker: string,
  finish: string,
) {
  return Bun.spawn(
    treeServiceLinuxParent([
      'bash',
      '-c',
      treeServiceLinuxWrapper({
        argv: [
          'sh',
          '-c',
          'test ! -e /dev/fd/3 && test ! -e /dev/fd/4 || exit 41; ' +
            'until test -f "$1"; do sleep 0.02; done; exit 42',
          'sh',
          finish,
        ],
        ports,
        readiness: { port: ports[0]!.port },
        marker,
      }),
    ]),
    {
      stdio: ['ignore', 'inherit', 'inherit', ...descriptors],
      detached: true,
    },
  )
}

test.skipIf(!Bun.which('socat'))(
  'real shell relays two ports to an IPv6-only app, restarts socat and cleans up on exit (requires socat)',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'tree-relay-'))
    const marker = join(directory, 'ready')
    const finish = join(directory, 'finish')
    using firstAppPort = listen()
    using secondAppPort = listen()
    using firstFront = listen()
    using secondFront = listen()
    const first = { port: firstAppPort.port, hostPort: firstFront.port, fd: 3 }
    const second = { port: secondAppPort.port, hostPort: secondFront.port, fd: 4 }
    firstAppPort.stop(true)
    secondAppPort.stop(true)
    const descriptors = [listenerFd(firstFront), listenerFd(secondFront)]
    const hostSockets =
      process.platform === 'linux'
        ? descriptors.map((fd) => readlinkSync(`/proc/self/fd/${fd}`))
        : []
    const ports = [
      { port: first.port, fd: first.fd },
      { port: second.port, fd: second.fd },
    ]
    const child = spawnWrapper(ports, descriptors, marker, finish)
    firstFront.stop(true)
    secondFront.stop(true)
    const relayGroups = new Set<number>()
    try {
      await Bun.sleep(220)
      expect(existsSync(marker)).toBe(false)
      using _firstApp = Bun.serve({
        hostname: '::1',
        port: first.port,
        fetch: () => new Response('first'),
      })
      using _secondApp = Bun.serve({
        hostname: '::1',
        port: second.port,
        fetch: () => new Response('second'),
      })
      await until(() => existsSync(marker) || undefined)
      expect(await responseAt(first.hostPort)).toBe('first')
      expect(await responseAt(second.hostPort)).toBe('second')
      const relays = relayProcesses(child.pid)
      for (const relay of relays) relayGroups.add(relay.pgid)
      expectRelayDescriptorIsolation(relays, hostSockets)
      const original = relays.find(({ command }) => command.includes('ACCEPT-FD:3,fork'))!
      process.kill(original.pid, 'SIGKILL')
      await until(() =>
        relayProcesses(child.pid).find(
          ({ pid, pgid }) => pid !== original.pid && pgid === original.pgid,
        ),
      )
      expect(await responseAt(first.hostPort)).toBe('first')
      writeFileSync(finish, '')
      await until(() => child.exitCode ?? undefined)
      expect(await child.exited).toBe(42)
      expectListenerReleased(first.hostPort)
      expectListenerReleased(second.hostPort)
    } finally {
      writeFileSync(finish, '')
      for (const relay of relayProcesses(child.pid)) relayGroups.add(relay.pgid)
      stopRelayGroups(relayGroups)
      await child.exited
      rmSync(directory, { recursive: true, force: true })
    }
  },
  10_000,
)
