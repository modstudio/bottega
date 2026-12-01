import { describe, expect, test } from 'bun:test'
import { liveCommandRunsGit, type ReleaseSettings } from './project-injection.ts'
import { validateProjectSettings } from './projects.ts'

const release: ReleaseSettings = {
  rungs: [
    {
      name: 'production',
      branch: 'production',
      live: 'read live commit',
    },
  ],
  mergeMethod: 'squash',
  requiredChecks: [],
}

describe('release entry-point settings', () => {
  test.each([
    [
      { ...release.rungs[0]!, live: undefined, entryPoints: ['hub/src/hosted.ts'] },
      [
        expect.stringContaining(
          'release rung "production" declares entryPoints; add a live probe or drop entryPoints',
        ),
      ],
    ],
    [
      { ...release.rungs[0]!, entryPoints: ['hub/**', '../outside.ts'] },
      [
        expect.stringContaining('release.rungs.0.entryPoints.0: must not contain glob characters'),
        expect.stringContaining(
          'release.rungs.0.entryPoints.1: must not contain a .. path segment',
        ),
      ],
    ],
    [{ ...release.rungs[0]!, entryPoints: ['hub/src/hosted.ts'] }, []],
  ])('validates entry-point schema %#', (rung, expected) => {
    expect(validateProjectSettings({ release: { ...release, rungs: [rung] } }, 'strict')).toEqual(
      expected,
    )
  })
})

describe('release rung settings', () => {
  test.each([
    [{ idleMs: 25, totalMs: 50 }, []],
    [{ idleMs: 0 }, [expect.stringContaining('release.rungs.0.idleMs')]],
    [{ totalMs: 1.5 }, [expect.stringContaining('release.rungs.0.totalMs')]],
    [
      { idleMs: 21_600_001 },
      [expect.stringContaining('must be at most 21600000 milliseconds (6 hours)')],
    ],
  ])('validates optional rung bounds %#', (bounds, expected) => {
    const rung = { ...release.rungs[0]!, ...bounds }
    expect(validateProjectSettings({ release: { ...release, rungs: [rung] } }, 'strict')).toEqual(
      expected,
    )
  })

  test.each([
    ['present', { ...release.rungs[0]!, preflight: 'check credentials' }, []],
    [
      'empty',
      { ...release.rungs[0]!, preflight: ' ' },
      [expect.stringContaining('release.rungs.0.preflight: Too small')],
    ],
    ['absent', release.rungs[0]!, []],
  ])('validates a %s preflight command', (_name, rung, expected) => {
    expect(validateProjectSettings({ release: { ...release, rungs: [rung] } }, 'strict')).toEqual(
      expected,
    )
  })

  test.each([
    [
      { ...release.rungs[0]!, live: ' ' },
      [expect.stringContaining('release.rungs.0.live: Too small')],
    ],
    [
      {
        ...release.rungs[0]!,
        live: undefined,
        requiredWhenChanged: ['shared/record/migrations/**'],
      },
      [
        expect.stringContaining(
          'release rung "production" declares requiredWhenChanged; add a live probe or drop requiredWhenChanged',
        ),
      ],
    ],
    [{ ...release.rungs[0]!, live: undefined, releasesWhenChanged: ['src/**'] }, []],
    [
      { ...release.rungs[0]!, releasesWhenChanged: [] },
      [expect.stringContaining('release.rungs.0.releasesWhenChanged: Too small')],
    ],
    [
      { ...release.rungs[0]!, live: undefined, releasesWhenChanged: [' '] },
      [expect.stringContaining('release.rungs.0.releasesWhenChanged.0: Too small')],
    ],
  ])('validates release rung schema %#', (rung, expected) => {
    expect(validateProjectSettings({ release: { ...release, rungs: [rung] } }, 'strict')).toEqual(
      expected,
    )
  })

  test('refuses a deploy-only rung on write while allowing the existing shape on read', () => {
    const settings = {
      release: {
        ...release,
        rungs: [{ name: 'production', branch: 'production', deploy: 'bun run deploy' }],
      },
    }
    expect(validateProjectSettings(settings, 'strict')).toEqual([
      expect.stringContaining(
        'release rung "production" declares a deploy command; add a live probe that prints the commit the running deployment was built from, or drop deploy',
      ),
    ])
    expect(validateProjectSettings(settings, 'strip')).toEqual([])
  })

  test('accepts liveVersion wherever a live probe is required', () => {
    const liveVersion = {
      command: 'npm view @segnavia/format version',
      file: 'packages/format/package.json',
      key: 'release.version',
    }
    expect(
      validateProjectSettings(
        {
          release: {
            ...release,
            rungs: [
              {
                name: 'production',
                branch: 'production',
                deploy: 'bun run deploy',
                requiredWhenChanged: ['packages/format/**'],
                entryPoints: ['packages/format/package.json'],
                liveVersion,
              },
            ],
          },
        },
        'strict',
      ),
    ).toEqual([])
  })

  test('refuses a rung that declares both live probe forms', () => {
    expect(
      validateProjectSettings(
        {
          release: {
            ...release,
            rungs: [
              {
                ...release.rungs[0]!,
                liveVersion: {
                  command: 'npm view package version',
                  file: 'package.json',
                  key: 'version',
                },
              },
            ],
          },
        },
        'strict',
      ),
    ).toEqual([
      expect.stringContaining('rung production declares both live and liveVersion; keep one'),
    ])
  })
})

describe('live command Git refusal', () => {
  test.each([
    'git log --oneline',
    'cd x && git rev-parse HEAD',
    '$(git log --oneline)',
    '`git status`',
    "sh -c 'git status'",
    'bash -c "echo ready; git status"',
    '/usr/bin/git status',
    "eval 'git status'",
  ])('finds Git in %j', (command) => {
    expect(liveCommandRunsGit(command)).not.toBeNull()
  })

  test.each([
    'curl https://api.github.com/repos/example/project',
    'gh api repos/example/project',
    'npm view @segnavia/format version',
  ])('allows deployed-system probe %j', (command) => {
    expect(liveCommandRunsGit(command)).toBeNull()
  })

  test('strict register writes apply the refusal while strip reads preserve compatibility', () => {
    const settings = {
      release: {
        ...release,
        rungs: [{ ...release.rungs[0]!, live: "sh -c 'git rev-parse HEAD'" }],
      },
    }
    expect(validateProjectSettings(settings, 'strict')).toEqual([
      expect.stringContaining('live runs git against the local checkout'),
    ])
    expect(validateProjectSettings(settings, 'strip')).toEqual([])
  })
})
