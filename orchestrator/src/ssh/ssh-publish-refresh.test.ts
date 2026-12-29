import { expect, test } from 'bun:test'
import { bestEffortPublishAndRefreshSsh } from './ssh-publish-refresh.ts'

test('the files are refreshed after the entry is published, and both outcomes are returned', async () => {
  const steps: string[] = []
  const outcome = await bestEffortPublishAndRefreshSsh('retry', {
    publish: async () => {
      steps.push('publish')
      return { status: 'published', message: 'published' }
    },
    refresh: async () => {
      steps.push('refresh')
      return 'refresh note'
    },
  })
  expect(steps).toEqual(['publish', 'refresh'])
  expect(outcome).toEqual({
    publication: { status: 'published', message: 'published' },
    refresh: 'refresh note',
  })
})

test('without a record session the entry waits and the refresh is told so', async () => {
  const sessions: (boolean | undefined)[] = []
  const outcome = await bestEffortPublishAndRefreshSsh('retry', {
    sessionPresent: false,
    refresh: async (options) => {
      sessions.push(options?.sessionPresent)
      return null
    },
  })
  expect(outcome.publication.status).toBe('waiting-for-sign-in')
  expect(outcome.refresh).toBeNull()
  expect(sessions).toEqual([false])
})
