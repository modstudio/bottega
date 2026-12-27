import { expect, test } from 'bun:test'
import { formatLifecycleStageFailures } from './measure-lifecycle-stage-failures.ts'

test('stage-failure formatter omits zeroes and prints a total', () => {
  expect(
    formatLifecycleStageFailures([
      {
        project: 'alpha',
        failures: [
          { stage: 'release', failed: 2 },
          { stage: 'close', failed: 0 },
        ],
      },
      { project: 'beta', failures: [{ stage: 'gate', failed: 1 }] },
    ]),
  ).toEqual(['alpha release: 2', 'beta gate: 1', 'Total stage failures: 3'])
})
