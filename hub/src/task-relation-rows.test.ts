import { expect, test } from 'bun:test'
import { namedTaskKeys, relationsFromRows } from './task-relation-rows.ts'

const row = (key: string, parentKey: string | null = null) => ({
  record_id: `record-${key}`,
  key,
  title: key,
  status_category: 'open',
  parent_key: parentKey,
})

test('orders parents from the top and lists a named task once, outside the hierarchy', () => {
  const named = namedTaskKeys(['see DEV-9 and DEV-2', 'DEV-9 again, then DEV-3', null])
  expect(named).toEqual(['DEV-9', 'DEV-2', 'DEV-3'])
  const relations = relationsFromRows({
    task: row('DEV-3', 'DEV-2'),
    named,
    found: [row('DEV-9'), row('DEV-2', 'DEV-1'), row('DEV-1', 'DEV-3')],
    children: [],
  })
  expect(relations.ancestors.map((task) => task.key)).toEqual(['DEV-1', 'DEV-2'])
  expect(relations.mentioned.map((task) => task.key)).toEqual(['DEV-9'])
})
