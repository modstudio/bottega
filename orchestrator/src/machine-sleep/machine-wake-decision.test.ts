import { expect, test } from 'bun:test'
import type { HetznerImage, HetznerServer } from './hetzner-client.ts'
import { decideWakeFromServers, decideWakeFromSnapshots } from './machine-wake-decision.ts'

const server = (id: number, status: string): HetznerServer => ({
  id,
  name: 'linux-1',
  status,
  labels: {},
  server_type: { name: 'ccx33' },
  location: { name: 'ash' },
  public_net: { ipv4: { id: 3 }, ipv6: { id: 4 } },
})
const snapshot = (id: number, created: string): HetznerImage => ({
  id,
  status: 'available',
  created,
  labels: {},
})

test('selects running, power-on, and newest-snapshot recreate branches', () => {
  expect(
    decideWakeFromServers({ machineName: 'linux-1', servers: [server(1, 'running')] })?.kind,
  ).toBe('running')
  expect(decideWakeFromServers({ machineName: 'linux-1', servers: [server(1, 'off')] })?.kind).toBe(
    'power-on',
  )
  const decision = decideWakeFromSnapshots({
    machineName: 'linux-1',
    snapshots: [snapshot(1, '2026-01-01T00:00:00Z'), snapshot(2, '2026-02-01T00:00:00Z')],
  })
  expect(decision.kind === 'recreate' ? decision.snapshots.map(({ id }) => id) : []).toEqual([2, 1])
})

test('waits only for settling statuses and refuses other non-running statuses', () => {
  expect(
    decideWakeFromServers({ machineName: 'linux-1', servers: [server(1, 'starting')] })?.kind,
  ).toBe('wait')
  expect(
    decideWakeFromServers({ machineName: 'linux-1', servers: [server(1, 'initializing')] })?.kind,
  ).toBe('wait')
  expect(
    decideWakeFromServers({ machineName: 'linux-1', servers: [server(1, 'rebuilding')] }),
  ).toEqual({
    kind: 'refuse',
    cause: 'unsettled-status',
    reason: 'server 1 has status rebuilding',
  })
})

test('recreates only from available snapshots', () => {
  const decision = decideWakeFromSnapshots({
    machineName: 'linux-1',
    snapshots: [
      { ...snapshot(2, '2026-02-01T00:00:00Z'), status: 'creating' },
      snapshot(1, '2026-01-01T00:00:00Z'),
    ],
  })
  expect(decision.kind === 'recreate' ? decision.snapshots.map(({ id }) => id) : []).toEqual([1])
  expect(
    decideWakeFromSnapshots({
      machineName: 'linux-1',
      snapshots: [{ ...snapshot(2, '2026-02-01T00:00:00Z'), status: 'creating' }],
    }),
  ).toEqual({
    kind: 'refuse',
    cause: 'no-snapshot',
    reason: 'no machine or sleep snapshot is labeled linux-1',
  })
})

test('refuses multiple servers and an absent machine without snapshots', () => {
  expect(
    decideWakeFromServers({
      machineName: 'linux-1',
      servers: [server(11, 'running'), server(12, 'off')],
    }),
  ).toEqual({
    kind: 'refuse',
    cause: 'duplicate-servers',
    reason: 'more than one server is labeled linux-1: 11, 12',
  })
  expect(decideWakeFromSnapshots({ machineName: 'linux-1', snapshots: [] })).toEqual({
    kind: 'refuse',
    cause: 'no-snapshot',
    reason: 'no machine or sleep snapshot is labeled linux-1',
  })
})
