import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { renderRefusal } from '../../../shared/refusal.ts'
import {
  type ComposerRunner,
  composerContainerArgv,
  composerImageDockerfile,
  composerImageTag,
  ensureComposerImage,
  phpLineFromComposerJson,
} from './composer-container.ts'

test.each(['^8.5', '~8.5', '~8.5.0', '>=8.5', '8.5.*', '8.5'])(
  'reads PHP line from Composer constraint %s',
  (constraint) => {
    expect(phpLineFromComposerJson(JSON.stringify({ require: { php: constraint } }))).toBe('8.5')
  },
)

test('uses the lowest named version in the first constraint alternative', () => {
  expect(phpLineFromComposerJson('{"require":{"php":">=8.5 <9.0 || ^10.1"}}')).toBe('8.5')
})

test.each(['{}', '{"require":{}}', '{"require":{"php":"next"}}', 'not json'])(
  'refuses missing or unparseable require.php: %s',
  (text) => {
    const result = phpLineFromComposerJson(text)
    expect(typeof result).not.toBe('string')
    if (typeof result !== 'string') {
      expect(renderRefusal(result)).toContain('composer.json require.php')
      expect(renderRefusal(result)).toContain('declare a PHP version')
    }
  },
)

test('builds the documented image and exact container argv', () => {
  const dockerfile =
    'FROM php:8.5-cli\nRUN apt-get update && apt-get install -y --no-install-recommends unzip git && rm -rf /var/lib/apt/lists/*\nCOPY --from=composer:2 /usr/bin/composer /usr/bin/composer'
  const imageTag = `${PLATFORM_SLUG}-composer:php8.5-${createHash('sha256').update(dockerfile).digest('hex').slice(0, 12)}`
  expect(composerImageTag('8.5')).toBe(imageTag)
  expect(composerImageDockerfile('8.5')).toBe(dockerfile)
  expect(
    composerContainerArgv({
      line: '8.5',
      dir: '/work/tree',
      uid: 501,
      gid: 20,
      cacheDir: '/state/composer-cache',
      args: ['dump-autoload'],
    }),
  ).toEqual([
    'docker',
    'run',
    '--rm',
    '--user',
    '501:20',
    '-e',
    'COMPOSER_HOME=/tmp/composer-home',
    '-e',
    'COMPOSER_CACHE_DIR=/composer-cache',
    '-v',
    '/state/composer-cache:/composer-cache',
    '-v',
    '/work/tree:/work/tree',
    '-w',
    '/work/tree',
    imageTag,
    'composer',
    'dump-autoload',
    '--ignore-platform-req=ext-*',
  ])
})

test('inspects before building and passes the Dockerfile on stdin only after a miss', () => {
  const calls: Array<{ argv: string[]; stdin?: string }> = []
  const runner: ComposerRunner = (argv, options) => {
    calls.push({ argv, ...options })
    return { exitCode: argv[1] === 'image' ? 1 : 0, stdout: '', stderr: '' }
  }
  ensureComposerImage('8.5', runner)
  const dockerfile = composerImageDockerfile('8.5')
  const imageTag = `${PLATFORM_SLUG}-composer:php8.5-${createHash('sha256').update(dockerfile).digest('hex').slice(0, 12)}`
  expect(calls).toEqual([
    { argv: ['docker', 'image', 'inspect', imageTag] },
    {
      argv: ['docker', 'build', '-t', imageTag, '-'],
      stdin: dockerfile,
    },
  ])
})

test('content-addresses the image tag from its install-capable Dockerfile', () => {
  const dockerfile = composerImageDockerfile('8.5')
  const hash = createHash('sha256').update(dockerfile).digest('hex').slice(0, 12)
  expect(composerImageTag('8.5')).toBe(`${PLATFORM_SLUG}-composer:php8.5-${hash}`)
  expect(dockerfile).toContain('unzip')
  expect(dockerfile).toContain('git')
})

test('production code has no bare Composer argv outside the ruled setup exception', () => {
  const sourceRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
  const files: string[] = []
  const visit = (directory: string) => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name)
      if (statSync(path).isDirectory()) visit(path)
      else if (path.endsWith('.ts') && !path.endsWith('.test.ts')) files.push(path)
    }
  }
  visit(sourceRoot)
  const offenders = files.flatMap((path) => {
    const source = readFileSync(path, 'utf8')
    if (
      !/(?:\[\s*['"]composer['"]|command:\s*['"]composer['"]|['"`]composer\s+(?:install|update|dump-autoload)\b)/m.test(
        source,
      )
    )
      return []
    const relative = path.slice(sourceRoot.length + 1)
    if (relative === 'recipe/composer-container.ts') return []
    if (
      relative === 'setup/setup-toolchain.ts' &&
      source.includes('host composer in inferred setup recipes: follow-up note 01a2a3af')
    )
      return []
    return [relative]
  })
  expect(offenders).toEqual([])
})
