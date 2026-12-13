import { expect, test } from 'bun:test'
import { readHostedMigrateUrl } from './read-hosted-migrate-url.ts'

test('an unresolved migrate credential names only its current config path', async () => {
  const stderr: string[] = []
  const exitCode = await readHostedMigrateUrl({
    outputIsTTY: false,
    resolveCredential: async () => {
      throw new Error('no project bottega')
    },
    writeError: (message) => stderr.push(message),
  })

  expect(exitCode).toBe(2)
  expect(stderr.join('\n')).toContain('postgres/owner/connection-url')
  expect(stderr.join('\n')).not.toContain('postgres/owner/url')
})
