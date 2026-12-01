import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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

test('release check passes the measured local Bun version to the runtime guard', async () => {
  const root = mkdtempSync(join(tmpdir(), 'release-check-tree-'))
  try {
    mkdirSync(join(root, 'scripts', 'quality', 'record-client-contracts'), { recursive: true })
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: PLATFORM_SLUG, version: '1.2.3' }),
    )
    writeFileSync(join(root, 'scripts', 'quality', 'record-client-contract.json'), '{}\n')
    writeFileSync(join(root, 'scripts', 'quality', 'record-client-contracts', '1.2.3.json'), '{}\n')
    writeFileSync(join(root, 'scripts', 'quality', 'release-rungs.json'), '{"rungs":[]}\n')
    writeFileSync(join(root, '.bun-version'), '1.4.4\n')

    const checked = await checkRelease(
      'v1.2.3',
      '/caller',
      {},
      {},
      {
        gitToplevel: () => root,
        isCheckoutRoot: () => true,
        registeredCheckoutPath: () => null,
      },
      { localBunVersion: () => null },
    )

    expect(checked.runtimeConfigGuardSkip).toContain('no bun was found on PATH')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
