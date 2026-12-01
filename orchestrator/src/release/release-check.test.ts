import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { checkRelease } from './release-check.ts'

test('release check reads the package from the checkout selected by the working directory', async () => {
  const root = mkdtempSync(join(tmpdir(), 'release-check-tree-'))
  try {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: PLATFORM_SLUG, version: '1.2.3' }),
    )
    await expect(
      checkRelease(
        'v9.9.9',
        '/caller',
        {},
        {},
        {
          gitToplevel: () => root,
          registeredCheckoutPath: () => null,
        },
      ),
    ).rejects.toThrow('reported version 1.2.3 does not match release tag v9.9.9')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
