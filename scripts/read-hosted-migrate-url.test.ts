import { expect, test } from 'bun:test'
import { readHostedMigrateUrl } from './read-hosted-migrate-url.ts'

test('an unresolved migrate credential names its variable and non-printing mapping command', async () => {
  const stderr: string[] = []
  const exitCode = await readHostedMigrateUrl({
    outputIsTTY: false,
    resolveCredential: async () => {
      throw new Error('no project')
    },
    writeError: (message) => stderr.push(message),
  })

  expect(exitCode).toBe(2)
  expect(stderr.join('\n')).toContain('postgres/owner/connection-url')
  expect(stderr.join('\n')).toContain('BOTTEGA_RECORD_MIGRATE_URL')
  expect(stderr.join('\n')).toContain(`'config' 'run'`)
  expect(stderr.join('\n')).toContain(
    `'sh' '-c' 'export BOTTEGA_RECORD_MIGRATE_URL="$POSTGRES_OWNER_CONNECTION_URL"; unset POSTGRES_OWNER_CONNECTION_URL; exec "$@"'`,
  )
  expect(stderr.join('\n')).not.toContain('postgres/owner/url')
})
