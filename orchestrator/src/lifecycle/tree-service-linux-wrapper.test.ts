import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { treeServiceLinuxWrapper } from './tree-service-linux-wrapper.ts'

const ports = [
  { port: 3000, fd: 3 },
  { port: 3001, fd: 4 },
]

test.each([0, 1, 2])('wrapper passes %i listeners only to their relays', (count) => {
  const text = treeServiceLinuxWrapper({
    argv: ['serve'],
    ports: ports.slice(0, count),
    readiness: { port: 3000 },
    marker: '/logs/web.ready',
  })
  const closes = [' 3<&-', ' 4<&-'].slice(0, count).join('')
  expect<string[]>(Array.from(text.match(/ACCEPT-FD:\d+,fork/g) ?? [])).toEqual(
    ['ACCEPT-FD:3,fork', 'ACCEPT-FD:4,fork'].slice(0, count),
  )
  expect(text).toContain(`\nserve${closes}\ncode=$?`)
  expect(text).toContain(`)${closes} &\nreadiness_pid=$!`)
  const relays = [' -"$relay_3"', ' -"$relay_4"'].slice(0, count).join('')
  expect(text).toContain(`\nkill --${relays} -"$readiness_pid" 2>/dev/null\n`)
  expect(text).toContain("for address in 127.0.0.1 '[::1]'")
  if (count === 2) {
    expect(text).toContain(') 4<&- &\nrelay_3=$!')
    expect(text).toContain(') 3<&- &\nrelay_4=$!')
  }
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

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return
    await Bun.sleep(10)
  }
  throw new Error('condition did not become true')
}

test.skipIf(!Bun.which('socat'))(
  'real shell relays to an IPv6-only app and cleans up on exit (requires socat)',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'tree-relay-'))
    const marker = join(directory, 'ready')
    const finish = join(directory, 'finish')
    using front = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
    using reservation = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
    const port = reservation.port
    const hostPort = front.port
    reservation.stop(true)
    const child = Bun.spawn(
      [
        'bash',
        '-c',
        treeServiceLinuxWrapper({
          argv: ['sh', '-c', 'until test -f "$1"; do sleep 0.02; done; exit 42', 'sh', finish],
          ports: [{ port, fd: 3 }],
          readiness: { port },
          marker,
        }),
      ],
      {
        stdio: ['ignore', 'inherit', 'inherit', (front as typeof front & { fd: number }).fd],
        detached: true,
      },
    )
    front.stop(true)
    try {
      await Bun.sleep(220)
      expect(existsSync(marker)).toBe(false)
      const app = Bun.serve({
        hostname: '::1',
        port,
        fetch: () => new Response('app'),
      })
      try {
        await until(() => existsSync(marker))
        const response = await fetch(`http://127.0.0.1:${hostPort}`, {
          signal: AbortSignal.timeout(1000),
        })
        expect(await response.text()).toBe('app')
      } finally {
        await app.stop(true)
      }
      writeFileSync(finish, '')
      expect(await child.exited).toBe(42)
      const released = Bun.listen({
        hostname: '127.0.0.1',
        port: hostPort,
        exclusive: true,
        socket: { data() {} },
      })
      released.stop(true)
    } finally {
      writeFileSync(finish, '')
      await child.exited
      rmSync(directory, { recursive: true, force: true })
    }
  },
)
