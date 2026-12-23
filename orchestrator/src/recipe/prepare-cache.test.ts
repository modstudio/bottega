import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareCacheDirectory } from '../../../shared/state-directory.ts'
import { composerImageTag } from './composer-container.ts'
import {
  type PrepareRunner,
  prepareKey,
  prepareKeyPaths,
  preparePhpDockerCache,
  reclaimPrepareCache,
} from './prepare-cache.ts'

const roots: string[] = []
const fixture = (packageLock = true) => {
  const root = mkdtempSync(join(tmpdir(), 'orch-prepare-cache-'))
  roots.push(root)
  const tree = join(root, 'tree')
  const state = join(root, 'state')
  mkdirSync(tree)
  writeFileSync(join(tree, 'composer.json'), '{"require":{"php":"^8.5"}}')
  writeFileSync(join(tree, 'composer.lock'), '{"packages":[]}')
  if (packageLock) {
    writeFileSync(join(tree, 'package.json'), '{"dependencies":{}}')
    writeFileSync(join(tree, 'package-lock.json'), '{"lockfileVersion":3}')
  }
  return { root, tree, env: { BOTTEGA_STATE_HOME: state } }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test('prepare key covers sorted paths, contents, platform, and architecture', () => {
  const inputs = [
    { path: 'package-lock.json', contents: 'npm' },
    { path: 'composer.lock', contents: 'composer' },
  ]
  const baseline = prepareKey(inputs, 'linux', 'x64')
  expect(prepareKey([...inputs].reverse(), 'linux', 'x64')).toBe(baseline)
  expect(prepareKey([{ ...inputs[0]!, contents: 'changed' }, inputs[1]!], 'linux', 'x64')).not.toBe(
    baseline,
  )
  expect(prepareKey(inputs, 'darwin', 'x64')).not.toBe(baseline)
  expect(prepareKey(inputs, 'linux', 'arm64')).not.toBe(baseline)
})

test('prepare key paths add composer.json, whose require.php picks the PHP line', () => {
  expect(prepareKeyPaths(['composer.lock', 'package-lock.json', 'composer.lock'])).toEqual([
    'composer.json',
    'composer.lock',
    'package-lock.json',
  ])
})

test('the first prepare builds once and a later prepare with the same key builds nothing', () => {
  const { tree, env } = fixture()
  const commands: string[] = []
  const runner: PrepareRunner = (argv, cwd) => {
    commands.push(argv.join(' '))
    if (argv[0] === 'docker' && argv[1] === 'run') mkdirSync(join(cwd, 'vendor'))
    if (argv[0] === 'npm') mkdirSync(join(cwd, 'node_modules'))
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  const input = {
    env,
    project: 'project',
    tree,
    lockfiles: ['composer.lock', 'package-lock.json'],
    platform: 'linux' as const,
    arch: 'x64',
    runner,
    now: () => '2026-12-17T00:00:00.000Z',
  }
  const first = preparePhpDockerCache(input)
  expect(first.built).toBeTrue()
  expect(existsSync(join(first.directory, 'manifest.json'))).toBeFalse()
  first.complete('cp')
  const second = preparePhpDockerCache(input)
  const imageTag = composerImageTag('8.5')
  expect(second).toMatchObject({ key: first.key, built: false })
  expect(commands).toEqual([
    `docker image inspect ${imageTag}`,
    expect.stringMatching(
      new RegExp(
        `^docker run --rm --user \\d+:\\d+ -e COMPOSER_HOME=/tmp/composer-home -e COMPOSER_CACHE_DIR=/composer-cache -v .*/composer-cache:/composer-cache -v .*:\\S+ -w \\S+ ${imageTag.replace('.', '\\.')} composer install --no-interaction --prefer-dist --no-scripts --no-autoloader --ignore-platform-req=ext-\\*$`,
      ),
    ),
    'npm ci',
  ])
  expect(JSON.parse(readFileSync(join(first.directory, 'manifest.json'), 'utf8'))).toMatchObject({
    key: first.key,
    backend: 'cp',
  })
})

test('composer path repositories refuse cached prepare with the declared override remedy', () => {
  const { tree, env } = fixture(false)
  writeFileSync(
    join(tree, 'composer.json'),
    '{"require":{"php":"^8.5"},"repositories":[{"type":"path","url":"../local-package"}]}',
  )
  expect(() =>
    preparePhpDockerCache({
      env,
      project: 'project',
      tree,
      lockfiles: ['composer.lock'],
      platform: 'linux',
      arch: 'x64',
      runner: (argv) => {
        if (argv[1] !== 'image') throw new Error('must refuse before install')
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    }),
  ).toThrow('path repository "../local-package"; declare phases.prepare.install')
})

test('reclamation keeps current, newest other, and every live snapshot key', () => {
  const { env } = fixture(false)
  const directory = prepareCacheDirectory(env, 'project')
  const manifests = [
    ['current', '2026-12-17T04:00:00.000Z'],
    ['previous', '2026-12-17T03:00:00.000Z'],
    ['live', '2026-12-17T02:00:00.000Z'],
    ['stale', '2026-12-17T01:00:00.000Z'],
  ] as const
  for (const [key, builtAt] of manifests) {
    mkdirSync(join(directory, key), { recursive: true })
    writeFileSync(
      join(directory, key, 'manifest.json'),
      JSON.stringify({ key, inputs: [], builtAt, backend: 'cp' }),
    )
  }
  const result = reclaimPrepareCache({
    directory,
    currentKey: 'current',
    liveKeys: new Set(['live']),
  })
  expect(result.removed).toEqual(['stale'])
  expect(result.kept.sort()).toEqual(['current', 'live', 'previous'])
})
