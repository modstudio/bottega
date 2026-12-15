import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { CONFIG_HOME_ENV } from '../../../shared/config-directory.ts'
import { useHostedRecord } from './record-use.ts'

const addresses = {
  recordApiUrl: 'https://api.example.test',
  hubHostedUrl: 'https://app.example.test',
}

test('discovers addresses, writes machine.toml, creates no env file, and warns about overrides', async () => {
  const root = mkdtempSync(join(tmpdir(), 'record-use-'))
  const output: string[] = []
  const warnings: string[] = []
  let requested = ''
  try {
    await useHostedRecord(
      'https://entry.example.test/',
      { log: (message) => output.push(message), warn: (message) => warnings.push(message) },
      {
        [CONFIG_HOME_ENV]: root,
        BOTTEGA_RECORD_API_URL: 'https://shell.example.test',
      },
      async (input) => {
        requested = String(input)
        return Response.json(addresses)
      },
    )
    expect(requested).toBe('https://entry.example.test/client-config')
    const machine = readFileSync(join(root, 'machine.toml'), 'utf8')
    expect(machine).toContain('api_url = "https://api.example.test"')
    expect(machine).toContain('url = "https://app.example.test"')
    expect(existsSync(join(root, `${PLATFORM_SLUG}.env`))).toBeFalse()
    expect(output.at(-1)).toBe(`next: ${PLATFORM_SLUG} record sign-in --email <email>`)
    expect(warnings).toEqual([
      'BOTTEGA_RECORD_API_URL=https://shell.example.test from the environment wins for this shell',
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('appends discovery to the address path with URL path operations', async () => {
  let requested = ''
  const root = mkdtempSync(join(tmpdir(), 'record-use-path-'))
  try {
    await useHostedRecord(
      'https://entry.example.test/record/',
      { log: () => undefined, warn: () => undefined },
      { [CONFIG_HOME_ENV]: root },
      async (input) => {
        requested = String(input)
        return Response.json(addresses)
      },
    )
    expect(requested).toBe('https://entry.example.test/record/client-config')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('refuses malformed discovery with the address it tried and the reason', async () => {
  await expect(
    useHostedRecord(
      'https://entry.example.test',
      { log: () => undefined, warn: () => undefined },
      { [CONFIG_HOME_ENV]: '/unused' },
      async () => Response.json({ hubHostedUrl: 'not a URL' }),
    ),
  ).rejects.toThrow(
    'cannot use hosted record at https://entry.example.test: the discovery response did not contain valid recordApiUrl and hubHostedUrl addresses',
  )
})
