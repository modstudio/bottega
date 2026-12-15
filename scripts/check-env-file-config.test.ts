import { expect, test } from 'bun:test'
import { envFileConfigViolations } from './check-env-file-config.ts'

test('a shared file read of a .env literal is refused', () => {
  expect(
    envFileConfigViolations([
      {
        path: 'shared/example.ts',
        source: `import { readFileSync } from 'node:fs'\nreadFileSync('/config/example.env', 'utf8')`,
      },
    ]),
  ).toEqual(['shared/example.ts:2: readFileSync reads a .env path as configuration'])
})

test('ordinary environment reads and non-env files remain allowed', () => {
  expect(
    envFileConfigViolations([
      {
        path: 'shared/example.ts',
        source: `import { readFileSync } from 'node:fs'\nreadFileSync('/config/machine.toml', 'utf8')\nprocess.env.NAME`,
      },
    ]),
  ).toEqual([])
})
