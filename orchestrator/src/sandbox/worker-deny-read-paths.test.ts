import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('the private list includes the target of a linked SSH file', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'private-list-')))
  try {
    mkdirSync(join(home, '.ssh'))
    const target = join(home, 'config-target')
    writeFileSync(target, 'fixture')
    symlinkSync(target, join(home, '.ssh', 'config'))
    const module = join(import.meta.dir, 'worker-deny-read-paths.ts')
    const result = Bun.spawnSync(
      [
        process.execPath,
        '--no-env-file',
        '-e',
        `const { workerDenyReadPaths } = await import(${JSON.stringify(module)}); console.log(JSON.stringify(workerDenyReadPaths(null)))`,
      ],
      { env: { ...process.env, HOME: home } },
    )
    expect(JSON.parse(result.stdout.toString())).toContain(target)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
