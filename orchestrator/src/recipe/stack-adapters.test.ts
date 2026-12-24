import { describe, expect, test } from 'bun:test'
import { inferRecipeStack } from '../repository-stack.ts'
import { composerImageTag } from './composer-container.ts'
import { bunLinkBackend, STACK_ADAPTERS } from './stack-adapters.ts'

const facts = {
  bunLock: false,
  bunLockb: false,
  composerLock: false,
  packageLock: false,
  composeFile: null,
  phpLine: null,
  uid: 501,
  gid: 20,
  composerCacheDir: '/state/composer-cache',
}

describe('recipe stack adapters', () => {
  test('infers only Bun and PHP with Docker', () => {
    expect(inferRecipeStack({ ...facts, bunLock: true })).toBe('bun')
    expect(inferRecipeStack({ ...facts, composerLock: true, composeFile: 'compose.yaml' })).toBe(
      'php-docker',
    )
    expect(inferRecipeStack({ ...facts, composerLock: true })).toBeNull()
    expect(inferRecipeStack(facts)).toBeNull()
  })

  test('selects and records Bun non-hardlink backends by platform', () => {
    expect(bunLinkBackend('darwin')).toBe('clonefile')
    expect(bunLinkBackend('linux')).toBe('copyfile')
    expect(bunLinkBackend('win32')).toBe('copyfile')
    expect(STACK_ADAPTERS.bun({ ...facts, platform: 'linux' }).provision).toEqual([
      {
        path: 'node_modules',
        method: 'install',
        lockfile: 'bun.lock',
        install: 'bun install --frozen-lockfile --backend copyfile',
        backend: 'copyfile',
        recipePhase: 'prepare',
      },
    ])
  })

  test('uses the detected legacy Bun lockfile when bun.lock is absent', () => {
    expect(
      STACK_ADAPTERS.bun({ ...facts, bunLockb: true, platform: 'linux' }).provision[0]?.lockfile,
    ).toBe('bun.lockb')
  })

  test('fills PHP installs and the first detected compose file', () => {
    expect(
      STACK_ADAPTERS['php-docker']({
        ...facts,
        platform: 'linux',
        packageLock: true,
        composeFile: 'compose.yml',
        phpLine: '8.5',
      }),
    ).toEqual({
      provision: [
        {
          path: 'vendor',
          method: 'install',
          lockfile: 'composer.lock',
          install: expect.stringMatching(
            /^docker run --rm .* -v \{path\}:\{path\} -w \{path\} \S+ composer install --no-interaction --prefer-dist --no-scripts --no-autoloader --ignore-platform-req=ext-\*$/,
          ),
          prepareCache: 'php-docker',
          recipePhase: 'prepare',
        },
        {
          path: 'node_modules',
          method: 'install',
          lockfile: 'package-lock.json',
          install: 'npm ci',
          prepareCache: 'php-docker',
          recipePhase: 'prepare',
        },
      ],
      create: [
        {
          name: 'composer autoload',
          run: {
            command: 'docker',
            args: [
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
              '{path}:{path}',
              '-w',
              '{path}',
              composerImageTag('8.5'),
              'composer',
              'dump-autoload',
              '--no-scripts',
              '--ignore-platform-req=ext-*',
            ],
          },
          recipePhase: 'provision',
        },
      ],
      compose: { files: ['compose.yml'] },
    })
  })

  test('keeps project scripts out of every php-docker Composer invocation', () => {
    const adapter = STACK_ADAPTERS['php-docker']({
      ...facts,
      platform: 'linux',
      composeFile: 'compose.yml',
      phpLine: '8.5',
    })
    const composerInvocations = [
      ...adapter.provision
        .flatMap((entry) => (entry.install ? [entry.install] : []))
        .filter((install) => install.includes(' composer ')),
      ...(adapter.create ?? [])
        .filter((entry) => entry.run.args.includes('composer'))
        .map((entry) => entry.run.args.join(' ')),
    ]

    expect(composerInvocations).not.toHaveLength(0)
    for (const invocation of composerInvocations) expect(invocation).toContain('--no-scripts')
  })
})
