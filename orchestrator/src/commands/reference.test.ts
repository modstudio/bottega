import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { register } from './reference.ts'

test('reference publish resolves the checkout root from a subdirectory', async () => {
  const originalCwd = process.cwd()
  const checkout = mkdtempSync(join(tmpdir(), 'reference-publish-checkout-'))
  const outside = mkdtempSync(join(tmpdir(), 'reference-publish-outside-'))
  const subdirectory = join(checkout, 'nested')
  const published: string[] = []
  const publish = async (root: string) => {
    published.push(root)
    return []
  }
  try {
    const initialized = Bun.spawnSync(['git', 'init', '--quiet', checkout], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (initialized.exitCode !== 0)
      throw new Error(initialized.stderr.toString().trim() || 'git init failed')
    mkdirSync(subdirectory)
    process.chdir(subdirectory)

    const program = new Command()
    register(program, { publish })
    await program.parseAsync(['reference', 'publish'], { from: 'user' })

    expect(published).toEqual([checkout])

    process.chdir(outside)
    const outsideProgram = new Command()
    register(outsideProgram, { publish })
    await expect(
      outsideProgram.parseAsync(['reference', 'publish'], { from: 'user' }),
    ).rejects.toThrow(
      `${PLATFORM_SLUG} doc reference publish: could not resolve the checkout top level for ${outside}; run ${PLATFORM_SLUG} doc reference publish from inside the checkout`,
    )
    expect(published).toEqual([checkout])
  } finally {
    process.chdir(originalCwd)
    rmSync(checkout, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})
