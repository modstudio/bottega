import { expect, test } from 'bun:test'
import { newestNewMessageCreatedAt } from './board-watch-pull.ts'

const oldMessage = { id: 'old', createdAt: '2026-12-14T18:00:00.000Z' }
const newMessage = { id: 'new', createdAt: '2026-12-14T20:00:00.000Z' }

test('newest creation time counts only messages absent before the pull', () => {
  expect(newestNewMessageCreatedAt(new Set(['old']), [newMessage])).toBe(
    Date.parse(newMessage.createdAt),
  )
  expect(newestNewMessageCreatedAt(new Set(['old']), [oldMessage])).toBeNull()
  expect(newestNewMessageCreatedAt(new Set(['old']), [oldMessage, newMessage])).toBe(
    Date.parse(newMessage.createdAt),
  )
  expect(newestNewMessageCreatedAt(new Set(['old']), [])).toBeNull()
  expect(
    newestNewMessageCreatedAt(new Set(['old']), [oldMessage, { id: 'bad', createdAt: 'unknown' }]),
  ).toBeNull()
})
