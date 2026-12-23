import { expect, test } from 'bun:test'
import { chooseLocalDocRow } from './doc-local-resolver.ts'

const address = { scope: 'global', subject: null, owner: null, slug: 'x' }
const row = (recordId: string, spaceId: string | null) => ({
  record_id: recordId,
  space_id: spaceId,
})

test('no row means no doc', () => {
  expect(chooseLocalDocRow(address, 'p', [])).toEqual({ kind: 'none' })
})

test('the owner space row wins over any other row', () => {
  expect(chooseLocalDocRow(address, 'p', [row('a', 'q'), row('b', 'p'), row('c', null)])).toEqual({
    kind: 'row',
    recordId: 'b',
  })
})

test('the only row is accepted when no row is in the owner space or the owner is unknown', () => {
  expect(chooseLocalDocRow(address, 'p', [row('a', 'q')])).toEqual({ kind: 'row', recordId: 'a' })
  expect(chooseLocalDocRow(address, null, [row('a', null)])).toEqual({ kind: 'row', recordId: 'a' })
})

test('two rows with no owner row refuse naming the address, the spaces and the report command', () => {
  const choice = chooseLocalDocRow(address, 'p', [row('a', 'q'), row('b', null)])
  expect(choice.kind).toBe('refused')
  if (choice.kind === 'refused') {
    expect(choice.message).toContain('global/_/x')
    expect(choice.message).toContain('q, (local)')
    expect(choice.message).toContain('record doc-owners')
  }
})
