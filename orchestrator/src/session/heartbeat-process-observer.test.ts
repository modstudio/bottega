import { expect, test } from 'bun:test'
import { heartbeatArmedFromProcessList } from './heartbeat-process-observer.ts'

test('process-list observation matches only the selected session heartbeat', () => {
  const fixture = [
    'malformed',
    '12 "unterminated',
    '13 /bin/sh /tmp/orch-heartbeat.sh session-other',
    "14 /bin/sh '/path with spaces/orch-heartbeat.sh' session-a",
  ].join('\n')

  expect(heartbeatArmedFromProcessList(fixture, 'session-a')).toBe(true)
  expect(heartbeatArmedFromProcessList(fixture, 'session-missing')).toBe(false)
})
