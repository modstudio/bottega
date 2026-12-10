import { expect, test } from 'bun:test'
import { OUTBOX_PAYLOAD_CONTRACTS } from './outbox-payload-contracts.ts'
import { assertRecordPayloadColumns } from './record-payload-columns.ts'

const { columns, laterAdded } = OUTBOX_PAYLOAD_CONTRACTS.refusal_override

test('an override payload queued before ruling ids existed is accepted and filled with null', () => {
  const queued = Object.fromEntries(
    columns.filter((column) => column !== 'rulingId').map((column) => [column, null]),
  )
  expect(() => assertRecordPayloadColumns('refusal_override', queued, columns)).toThrow(
    'unexpected column set',
  )
  const filled = { ...laterAdded, ...queued }
  expect(laterAdded).toEqual({ rulingId: null })
  expect(() => assertRecordPayloadColumns('refusal_override', filled, columns)).not.toThrow()
  expect(filled.rulingId).toBeNull()
})
