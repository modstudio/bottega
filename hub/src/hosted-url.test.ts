import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { CONFIG_HOME_ENV } from '../../shared/config-directory.ts'
import { setMachineValue } from '../../shared/machine-config.ts'
import { resolveHostedUrl } from './hosted-url.ts'

test('hosted URL resolves from machine config', () => {
  const temporaryRoot = mkdtempSync(join(tmpdir(), `${PLATFORM_SLUG}-hosted-url-`))
  try {
    const environment = { [CONFIG_HOME_ENV]: temporaryRoot }
    setMachineValue('hub.url', 'https://hub.example.test', environment)

    expect(resolveHostedUrl(environment)).toBe('https://hub.example.test')
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true })
  }
})
