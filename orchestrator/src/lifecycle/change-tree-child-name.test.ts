import { expect, test } from 'bun:test'
import {
  changeTreeComposeName,
  changeTreeComposeToken,
  changeTreeDatabaseName,
  changeTreeDatabaseToken,
  changeTreeLabelToken,
  changeTreeToken,
} from './change-tree-child-name.ts'

const id = '01A28041-4421-7695-A32D-19939CEF0D68'

test('all child names come from the normalized tree resource id', () => {
  expect(changeTreeToken(id)).toBe('01a2804144217695a32d19939cef0d68')
  expect(changeTreeComposeName(id)).toBe('t_01a2804144217695a32d19939cef0d68')
  expect(changeTreeDatabaseName(id, 'app')).toBe('t_01a2804144217695a32d19939cef0d68_app')
})

test('recognizes only canonical Compose, database and label names', () => {
  const token = '01a2804144217695a32d19939cef0d68'
  expect(changeTreeComposeToken(`t_${token}`)).toBe(token)
  expect(changeTreeDatabaseToken(`t_${token}_app`)).toBe(token)
  expect(changeTreeLabelToken(token)).toBe(token)
  expect(changeTreeComposeToken(`t_${token}_app`)).toBeNull()
  expect(changeTreeDatabaseToken(`t_${token}`)).toBeNull()
  expect(changeTreeLabelToken(`t_${token}`)).toBeNull()
})

test('database child keys are portable identifiers with bounded names', () => {
  expect(() => changeTreeDatabaseName(id, 'App')).toThrow('must match [a-z0-9_]+')
  expect(() => changeTreeDatabaseName(id, 'x'.repeat(29))).toThrow('no longer than 63')
})
