import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from './brand.ts'
import { CONFIG_HOME_ENV, resolveConfigRoot } from './config-directory.ts'

describe('config root resolution', () => {
  test('platform override wins over XDG and HOME', () => {
    expect(
      resolveConfigRoot({
        [CONFIG_HOME_ENV]: '/override/config',
        XDG_CONFIG_HOME: '/xdg/config',
        HOME: '/home/person',
      }),
    ).toBe('/override/config')
  })

  test('absolute XDG config home wins over HOME', () => {
    expect(resolveConfigRoot({ XDG_CONFIG_HOME: '/xdg/config', HOME: '/home/person' })).toBe(
      join('/xdg/config', PLATFORM_SLUG),
    )
  })

  test('HOME fallback also handles a relative XDG config home', () => {
    expect(resolveConfigRoot({ XDG_CONFIG_HOME: 'relative', HOME: '/home/person' })).toBe(
      join('/home/person', '.config', PLATFORM_SLUG),
    )
  })

  test('a relative platform override is refused with its remedy', () => {
    expect(() => resolveConfigRoot({ [CONFIG_HOME_ENV]: 'relative/config' })).toThrow(
      `${CONFIG_HOME_ENV} must be an absolute config root; set it to an absolute path`,
    )
  })
})

test('production sources do not read or write the harness env file', async () => {
  const root = join(import.meta.dir, '..')
  const glob = new Bun.Glob('**/*.{ts,tsx,js,mjs,cjs,py,sh}')
  const matches: string[] = []
  for (const concern of ['orchestrator', 'hub', 'shared', 'cli']) {
    for await (const relative of glob.scan({ cwd: join(root, concern), onlyFiles: true })) {
      if (/(?:^|\/)test(?:\/|$)|\.test\.[^.]+$/.test(relative)) continue
      const path = join(root, concern, relative)
      const source = readFileSync(path, 'utf8')
      let inspected = source
      if (`${concern}/${relative}` === 'orchestrator/src/sandbox/worker-deny-read-paths.ts') {
        const allowedDeclaration =
          /const\s+READONLY_LENS_OPERATOR_ENV_FILE\s*=\s*(['"])~\/\.claude\/\.env\1\s*;?/
        expect(
          allowedDeclaration.test(source),
          'worker-deny-read-paths.ts must retain exactly the allowed readonly-lens env-file declaration',
        ).toBe(true)
        inspected = source.replace(allowedDeclaration, '')
      }
      if (/\.claude\/\.env|['"]\.claude['"]\s*,\s*['"]\.env['"]/.test(inspected)) {
        matches.push(`${concern}/${relative}`)
      }
    }
  }
  expect(matches).toEqual([])
})
