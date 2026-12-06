import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { cliLoadSpawnRefusal, withCliLoadScratch } from './check-cli-load-spawns.ts'

test('the probe removes its scratch directory when an exit path throws', () => {
  let scratch = ''
  expect(() =>
    withCliLoadScratch((directory) => {
      scratch = directory
      throw new Error('probe failed')
    }),
  ).toThrow('probe failed')
  expect(existsSync(scratch)).toBeFalse()
})

describe('cliLoadSpawnRefusal', () => {
  test('accepts a process-free load', () => {
    expect(cliLoadSpawnRefusal([])).toBeNull()
  })

  test('names every command and loading module', () => {
    const refusal = cliLoadSpawnRefusal([
      { argv: ['git', 'rev-parse', '--git-common-dir'], module: 'hub/src/cli.ts', origin: null },
      {
        argv: ['git', '-C', '/repo', 'rev-parse'],
        module: 'orchestrator/src/cli/orch.ts',
        origin: 'at repositoryRootFromGit',
      },
    ])

    expect(refusal).toContain('hub/src/cli.ts: ["git","rev-parse","--git-common-dir"]')
    expect(refusal).toContain('orchestrator/src/cli/orch.ts: ["git","-C","/repo","rev-parse"]')
    expect(refusal).toContain('cleared by: move each subprocess-backed lookup')
  })
})
