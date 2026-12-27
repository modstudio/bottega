import { expect, test } from 'bun:test'
import {
  formatLifecycleStageFailures,
  parseLifecycleStageFailureOptions,
} from './measure-lifecycle-stage-failures.ts'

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

test('stage-failure options refuse a missing days value', () => {
  expect(() => parseLifecycleStageFailureOptions(['--days'])).toThrow(
    '--days requires an integer from 1 through 90',
  )
  expect(() => parseLifecycleStageFailureOptions(['--days', '--project', 'alpha'])).toThrow(
    '--days requires an integer from 1 through 90',
  )
})

test('stage-failure options refuse a missing project value', () => {
  expect(() => parseLifecycleStageFailureOptions(['--project'])).toThrow(
    '--project requires a name; pass --project <name>',
  )
  expect(() => parseLifecycleStageFailureOptions(['--project', '--days', '7'])).toThrow(
    '--project requires a name; pass --project <name>',
  )
})
