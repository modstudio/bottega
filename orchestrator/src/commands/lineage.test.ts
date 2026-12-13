import { expect, test } from 'bun:test'
import { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { register } from './lineage.ts'

test('lineage check reports exit status, elapsed time, and JSON', async () => {
  const priorExitCode = process.exitCode
  const lines: string[] = []
  const run = async (answer: 'covered' | 'not-covered', json = false) => {
    const program = new Command()
    register(program, {
      lineage: () => ({
        answer,
        relation: answer === 'covered' ? 'same' : 'diverged',
        reason: answer === 'covered' ? 'same commit' : 'diverged commits',
        elapsedMs: 12.5,
      }),
      output: (line) => lines.push(String(line)),
    })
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
      ...(json ? ['--json'] : []),
    ])
  }

  try {
    await run('not-covered')
    expect(process.exitCode).toBe(1)
    expect(lines.filter((line) => line === 'elapsed: 12.5ms')).toHaveLength(1)

    lines.length = 0
    await run('covered')
    expect(process.exitCode).toBe(0)
    expect(lines.filter((line) => line === 'elapsed: 12.5ms')).toHaveLength(1)

    lines.length = 0
    await run('covered', true)
    expect(JSON.parse(lines[0]!)).toEqual({
      answer: 'covered',
      relation: 'same',
      reason: 'same commit',
      elapsedMs: 12.5,
    })
  } finally {
    process.exitCode = priorExitCode ?? 0
  }
})
