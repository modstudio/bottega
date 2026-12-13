import { expect, test } from 'bun:test'
import { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { register } from '../commands/lineage.ts'

test('lineage command records through its injected dependency', async () => {
  const priorExitCode = process.exitCode
  let recorded = 0
  const program = new Command()
  register(program, {
    check: () => ({
      answer: 'not-covered',
      relation: 'diverged',
      reason: 'the live evidence does not cover the target',
      elapsedMs: 2,
    }),
    record: () => {
      recorded++
    },
  })

  try {
    await program.parseAsync([
      'node',
      PLATFORM_SLUG,
      'lineage',
      'check',
      '--evidence',
      'evidence',
      '--target',
      'target',
      '--kind',
      'release',
    ])
    expect(recorded).toBe(1)
  } finally {
    process.exitCode = priorExitCode
  }
})
