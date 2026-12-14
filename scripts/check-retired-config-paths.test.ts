import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { retiredConfigPathFindings } from './check-retired-config-paths.ts'

test('rejects retired config paths and accepts their current replacements', () => {
  const root = mkdtempSync(join(tmpdir(), 'retired-config-paths-'))
  const directory = join(root, 'scripts/deploy')
  mkdirSync(directory, { recursive: true })
  try {
    writeFileSync(join(directory, 'retired'), 'echo "postgres/owner/url"\n')
    writeFileSync(join(directory, 'current'), 'echo "postgres/owner/connection-url"\n')

    expect(retiredConfigPathFindings(root, ['scripts/deploy/retired'])).toEqual([
      "scripts/deploy/retired:1: string literal contains retired config path 'postgres/owner/url'",
    ])
    expect(retiredConfigPathFindings(root, ['scripts/deploy/current'])).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('rejects legacy credential identity builders unless directly replaced', () => {
  const root = mkdtempSync(join(tmpdir(), 'retired-config-identities-'))
  try {
    writeFileSync(
      join(root, 'identity.ts'),
      `credentialIdentityPath(
  CLAUDE_OAUTH_IDENTITY.provider,
  CLAUDE_OAUTH_IDENTITY.name,
  CLAUDE_OAUTH_IDENTITY.type,
)
credentialIdentityPath('postgres', 'owner', 'url')
replacementConfigPath(credentialIdentityPath('anthropic', null, 'oauth-token'))
const { provider, name, type } = CLAUDE_OAUTH_IDENTITY
credentialIdentityPath(provider, name, type)
replacementConfigPath(credentialIdentityPath(provider, name, type))
`,
    )

    expect(retiredConfigPathFindings(root, ['identity.ts'])).toEqual([
      'identity.ts:1: credentialIdentityPath builds legacy identity CLAUDE_OAUTH_IDENTITY without replacementConfigPath',
      "identity.ts:6: credentialIdentityPath builds retired path 'postgres/owner/url' without replacementConfigPath",
      'identity.ts:9: credentialIdentityPath builds legacy identity CLAUDE_OAUTH_IDENTITY without replacementConfigPath',
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
