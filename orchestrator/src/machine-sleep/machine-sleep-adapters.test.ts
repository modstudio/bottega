import { expect, test } from 'bun:test'
import { questionIdsForMachine } from './machine-sleep-adapters.ts'

test('waiting and inbox questions report their own ids only for this machine', () => {
  expect(
    questionIdsForMachine(
      [
        { question_record_id: 'waiting-here', machine_id: 'this-machine' },
        { question_record_id: 'waiting-elsewhere', machine_id: 'other-machine' },
      ],
      [
        { number: 12, record_id: 'inbox-here', machine_id: 'this-machine' },
        { number: 34, record_id: 'inbox-elsewhere', machine_id: 'other-machine' },
      ],
      'this-machine',
    ),
  ).toEqual(['waiting-here', 'q12'])
})
