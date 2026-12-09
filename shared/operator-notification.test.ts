import { expect, test } from 'bun:test'
import {
  type NotificationRuntime,
  notificationCommand,
  sendOperatorNotification,
} from './operator-notification.ts'

test('Linux notification delivery spawns notify-send instead of osascript', () => {
  const spawned: string[][] = []
  const runtime: NotificationRuntime = {
    platform: 'linux',
    which: (name) => (name === 'notify-send' || name === 'osascript' ? `/usr/bin/${name}` : null),
    spawn: (argv) => {
      spawned.push(argv)
      return { exited: Promise.resolve(0), unref: () => undefined }
    },
    error: () => undefined,
  }

  sendOperatorNotification({ title: 'Title', body: 'Body', link: '' }, runtime)

  expect(spawned).toEqual([['notify-send', 'Title', 'Body']])
  expect(spawned.flat()).not.toContain('osascript')
})

test('macOS notification commands omit empty links and preserve non-empty links', () => {
  const available = new Set(['terminal-notifier', 'osascript'])
  expect(notificationCommand('darwin', available, 'Title', 'Body', '')?.argv).toEqual([
    'terminal-notifier',
    '-title',
    'Title',
    '-message',
    'Body',
  ])
  expect(notificationCommand('darwin', available, 'Title', 'Body', 'http://link')?.argv).toEqual([
    'terminal-notifier',
    '-title',
    'Title',
    '-message',
    'Body',
    '-open',
    'http://link',
  ])
  expect(notificationCommand('darwin', new Set(['osascript']), 'Title', 'Body', '')?.argv).toEqual([
    'osascript',
    '-e',
    'display notification "Body" with title "Title"',
  ])
  expect(
    notificationCommand('darwin', new Set(['osascript']), 'Title', 'Body', 'http://link')?.argv,
  ).toEqual(['osascript', '-e', 'display notification "Body http://link" with title "Title"'])
})

test('unsupported notification platforms have no command', () => {
  expect(notificationCommand('win32', new Set(['notify-send']), 'Title', 'Body', '')).toBeNull()
})
