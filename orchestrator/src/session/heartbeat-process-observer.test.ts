import { expect, test } from 'bun:test'
import { heartbeatArmedFromProcessList } from './heartbeat-process-observer.ts'

test('process-list observation matches only the selected session heartbeat', () => {
  const fixture = [
    'malformed',
    '12 "unterminated',
    '13 /bin/sh /tmp/orch-heartbeat.sh session-other',
    "14 /bin/sh '/path with spaces/orch-heartbeat.sh' session-a",
    '15 /usr/bin/nohup /tmp/orch-heartbeat.sh session-redirect > /tmp/heartbeat.log',
    '16 /bin/sh -c exec /tmp/orch-heartbeat.sh session-stderr 2>&1',
  ].join('\n')

  expect(heartbeatArmedFromProcessList(fixture, 'session-a')).toBe(true)
  expect(heartbeatArmedFromProcessList(fixture, 'session-redirect')).toBe(true)
  expect(heartbeatArmedFromProcessList(fixture, 'session-stderr')).toBe(true)
  expect(heartbeatArmedFromProcessList(fixture, 'session-missing')).toBe(false)
})
