import { describe, expect, test } from 'bun:test'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gitAt } from '../../../shared/git.ts'
import { missingCommitFixture } from '../../test/fixtures/missing-commit.ts'
import {
  git,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import { gitFirstParent, readGitBlobPrefix } from '../git/git-environment.ts'
import {
  jsonStringAtPath,
  type LiveReadingCapture,
  mappedVersionCommit,
  newestVersionIntroduction,
  RELEASE_LIVE_READING_TIMEOUT_MS,
  readLiveCommit,
  readLiveVersion,
  unmappedVersionFailure,
  type VersionCommitReader,
  versionCommitReader,
  versionIntroducedAtCommit,
} from './live-reading.ts'

const fullCommit = 'ABCDEF0123456789ABCDEF0123456789ABCDEF01'
const content = (value: string) => ({ kind: 'content' as const, content: value })
const absent = { kind: 'absent' as const }

test('git blob and parent reads keep missing objects unknown', () => {
  const fixture = missingCommitFixture('live-reading-objects-')
  try {
    expect(readGitBlobPrefix(fixture.repo, fixture.missing, 'package.json', 1024)).toMatchObject({
      kind: 'cannot-tell',
      reason: expect.stringContaining(`git ls-tree ${fixture.missing} -- package.json`),
      establishingCommand: 'git fetch --all --prune',
    })
    expect(gitFirstParent(fixture.repo, fixture.missing)).toMatchObject({
      kind: 'cannot-tell',
      reason: expect.stringContaining(`git rev-parse ${fixture.missing}^@`),
      establishingCommand: 'git fetch --all --prune',
    })
  } finally {
    fixture.cleanup()
  }
})

test('a missing blob object under a readable tree stays unknown', () => {
  const repository = gitRepository('live-reading-blob')
  try {
    writeFileSync(join(repository, 'package.json'), JSON.stringify({ version: '0.48.0' }))
    git(repository, 'add', 'package.json')
    git(repository, 'commit', '-m', 'version')
    const commit = git(repository, 'rev-parse', 'HEAD')
    const blob = git(repository, 'rev-parse', 'HEAD:package.json')
    rmSync(join(repository, '.git', 'objects', blob.slice(0, 2), blob.slice(2)))
    expect(readGitBlobPrefix(repository, commit, 'package.json', 1024)).toMatchObject({
      kind: 'cannot-tell',
      reason: expect.stringContaining(`git cat-file blob ${commit}:package.json`),
      establishingCommand: 'git fetch --all --prune',
    })
  } finally {
    removeGitRepository(repository)
  }
})

test('version mapping never reads a missing-object failure as outside the branch', () => {
  const repository = gitRepository('live-reading-lineage')
  const settings = { file: 'package.json', key: 'version' }
  const missing = '0000000000000000000000000000000000000000'
  const reader: VersionCommitReader = {
    log: () => ({ code: 0, stdout: `${missing}\n` }),
    blob: (_cwd, commit) =>
      content(
        commit.endsWith('^')
          ? JSON.stringify({ version: '0.47.0' })
          : JSON.stringify({ version: '0.48.0' }),
      ),
    firstParent: (_cwd, commit) => ({ kind: 'found', commit: `${commit}^` }),
    isAncestor: versionCommitReader.isAncestor,
  }
  try {
    expect(() => mappedVersionCommit(repository, 'main', settings, '0.48.0', reader)).toThrow(
      /git fetch --all --prune/,
    )
    const main = git(repository, 'rev-parse', 'HEAD')
    git(repository, 'switch', '--orphan', 'other')
    writeFileSync(join(repository, 'package.json'), JSON.stringify({ version: '0.48.0' }))
    git(repository, 'add', 'package.json')
    git(repository, 'commit', '-m', 'unrelated version')
    const other = git(repository, 'rev-parse', 'HEAD')
    git(repository, 'branch', 'origin/main', main)
    const unrelatedReader = { ...reader, log: () => ({ code: 0, stdout: `${other}\n` }) }
    expect(mappedVersionCommit(repository, 'main', settings, '0.48.0', unrelatedReader)).toEqual({
      kind: 'unmapped',
    })
  } finally {
    removeGitRepository(repository)
  }
})

function read(capture: LiveReadingCapture) {
  return readLiveCommit('read-live', '/project', (command, cwd, timeoutMs) => {
    expect({ command, cwd, timeoutMs }).toEqual({
      command: 'read-live',
      cwd: '/project',
      timeoutMs: RELEASE_LIVE_READING_TIMEOUT_MS,
    })
    return capture
  })
}

describe('release live reading', () => {
  test('accepts exactly one full commit and lowercases it', () => {
    expect(read({ exitCode: 0, output: ` ${fullCommit}\n`, timedOut: false })).toEqual({
      ok: true,
      commit: fullCommit.toLowerCase(),
    })
  })

  test.each(['', `${fullCommit}\nextra`, 'abcdef0'])(
    'rejects output that is not one full commit: %j',
    (output) => {
      expect(read({ exitCode: 0, output, timedOut: false })).toMatchObject({
        ok: false,
        kind: 'invalid-output',
      })
    },
  )

  test('distinguishes a nonzero exit', () => {
    expect(read({ exitCode: 7, output: 'unavailable', timedOut: false })).toEqual({
      ok: false,
      kind: 'nonzero-exit',
      failure: 'live command failed (exit 7): unavailable',
    })
  })

  test('distinguishes a timeout from other failures', () => {
    expect(read({ exitCode: 1, output: 'partial', timedOut: true })).toEqual({
      ok: false,
      kind: 'timeout',
      failure: 'live reading timed out',
    })
  })

  test('withholds secret-shaped failure output', () => {
    const secret = 'password=fixture-not-a-real-secret'
    const reading = read({ exitCode: 2, output: secret, timedOut: false })
    expect(reading).toMatchObject({ ok: false, kind: 'nonzero-exit' })
    expect(reading).not.toEqual(
      expect.objectContaining({ failure: expect.stringContaining(secret) }),
    )
  })
})

describe('release live version decisions', () => {
  const versionFile = JSON.stringify({ package: { release: { version: '0.48.0' } } })
  const settings = { file: 'package.json', key: 'package.version' }

  function fakeVersionReader(facts: {
    log?: { code: number; stdout: string }
    blobs?: Record<string, string | null>
    ancestors?: string[]
  }): VersionCommitReader {
    return {
      log: (_cwd: string, _args: string[]) => facts.log ?? { code: 0, stdout: '' },
      blob: (_cwd: string, commit: string, _file: string, _maxBytes: number) =>
        facts.blobs?.[commit] ? content(facts.blobs[commit]) : absent,
      firstParent: (_cwd: string, commit: string) => ({
        kind: 'found',
        commit: `${commit}^`,
      }),
      isAncestor: (_cwd: string, commit: string, _branchRef: string) =>
        facts.ancestors?.includes(commit) ?? false,
    }
  }

  test('keeps a failed real git log unknown', () => {
    const fixture = missingCommitFixture('live-reading-log-')
    try {
      git(fixture.repo, 'update-ref', 'refs/remotes/origin/main', fixture.head)
      expect(
        mappedVersionCommit(
          fixture.repo,
          'main',
          { file: 'package.json', key: 'version' },
          '1.0.0',
        ),
      ).toMatchObject({
        kind: 'cannot-tell',
        reason: expect.stringContaining('git log --format=%H'),
        establishingCommand: 'git fetch --all --prune',
      })
    } finally {
      fixture.cleanup()
    }
  })

  test('keeps a failed first-parent blob read unknown', () => {
    const repository = gitRepository('live-reading-parent-blob')
    try {
      const parent = git(repository, 'rev-parse', 'HEAD')
      writeFileSync(join(repository, 'package.json'), '{ "package": { "version": "1.0.0" } }\n')
      git(repository, 'add', 'package.json')
      git(repository, 'commit', '-m', 'introduce version')
      const commit = git(repository, 'rev-parse', 'HEAD')
      rmSync(join(repository, '.git', 'objects', parent.slice(0, 2), parent.slice(2)))
      const reader = { ...versionCommitReader, log: () => ({ code: 0, stdout: `${commit}\n` }) }
      expect(mappedVersionCommit(repository, 'main', settings, '1.0.0', reader)).toMatchObject({
        kind: 'cannot-tell',
        reason: expect.stringContaining(`git ls-tree ${parent} -- package.json`),
        establishingCommand: 'git fetch --all --prune',
      })
    } finally {
      removeGitRepository(repository)
    }
  })

  test('keeps an absent parent file and a root commit as facts', () => {
    const repository = gitRepository('live-reading-facts')
    const rootRepository = gitRepository('live-reading-root')
    try {
      writeFileSync(join(repository, 'package.json'), '{ "package": { "version": "1.0.0" } }\n')
      git(repository, 'add', 'package.json')
      git(repository, 'commit', '-m', 'introduce version')
      const introduction = git(repository, 'rev-parse', 'HEAD')
      git(repository, 'update-ref', 'refs/remotes/origin/main', introduction)
      expect(mappedVersionCommit(repository, 'main', settings, '1.0.0')).toEqual({
        kind: 'mapped',
        commit: introduction,
      })

      writeFileSync(join(rootRepository, 'package.json'), '{ "package": { "version": "1.0.0" } }\n')
      git(rootRepository, 'add', 'package.json')
      git(rootRepository, 'commit', '--amend', '--no-edit')
      const root = git(rootRepository, 'rev-parse', 'HEAD')
      git(rootRepository, 'update-ref', 'refs/remotes/origin/main', root)
      expect(mappedVersionCommit(rootRepository, 'main', settings, '1.0.0')).toEqual({
        kind: 'mapped',
        commit: root,
      })
    } finally {
      removeGitRepository(repository)
      removeGitRepository(rootRepository)
    }
  })

  test('keeps a real empty log as unmapped', () => {
    const repository = gitRepository('live-reading-no-hit')
    try {
      git(repository, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
      expect(mappedVersionCommit(repository, 'main', settings, '1.0.0')).toEqual({
        kind: 'unmapped',
      })
    } finally {
      removeGitRepository(repository)
    }
  })

  test('reads a string through a dot path', () => {
    expect(jsonStringAtPath(versionFile, 'package.release.version')).toBe('0.48.0')
    expect(jsonStringAtPath(versionFile, 'package.version')).toBeNull()
  })

  test('rejects a removal hit and confirms an introduction', () => {
    expect(
      versionIntroducedAtCommit({
        current: content(JSON.stringify({ version: '0.49.0' })),
        firstParent: content(JSON.stringify({ version: '0.48.0' })),
        key: 'version',
        version: '0.48.0',
      }),
    ).toEqual({ kind: 'not-introduced' })
    expect(
      versionIntroducedAtCommit({
        current: content(JSON.stringify({ version: '0.48.0' })),
        firstParent: content(JSON.stringify({ version: '0.47.0' })),
        key: 'version',
        version: '0.48.0',
      }),
    ).toEqual({ kind: 'introduced' })
  })

  test('chooses the newest confirmed introduction after a re-introduction', () => {
    expect(
      newestVersionIntroduction([
        { commit: 'reintroduced', introduced: { kind: 'introduced' }, branchAncestor: true },
        { commit: 'removal', introduced: { kind: 'not-introduced' }, branchAncestor: true },
        { commit: 'original', introduced: { kind: 'introduced' }, branchAncestor: true },
      ]),
    ).toEqual({ kind: 'mapped', commit: 'reintroduced' })
  })

  test('returns the unmapped-version outcome when no introduction matches', () => {
    expect(newestVersionIntroduction([])).toEqual({ kind: 'unmapped' })
    expect(unmappedVersionFailure('0.48.0', 'package.json', 'main')).toEqual({
      ok: false,
      kind: 'unmapped-version',
      failure: 'served version 0.48.0 is not introduced in package.json on main',
    })
  })

  test('maps the newest confirmed ancestor after a revert and re-introduction', () => {
    const logCalls: { cwd: string; args: string[] }[] = []
    const ancestorCalls: { cwd: string; commit: string; branchRef: string }[] = []
    const reader = fakeVersionReader({
      log: { code: 0, stdout: 'reintroduced\nremoval\nother-branch\noriginal\n' },
      blobs: {
        reintroduced: JSON.stringify({ package: { version: '0.48.0' } }),
        'reintroduced^': JSON.stringify({ package: { version: '0.47.0' } }),
        removal: JSON.stringify({ package: { version: '0.49.0' } }),
        'removal^': JSON.stringify({ package: { version: '0.48.0' } }),
        'other-branch': JSON.stringify({ package: { version: '0.48.0' } }),
        'other-branch^': JSON.stringify({ package: { version: '0.47.0' } }),
        original: JSON.stringify({ package: { version: '0.48.0' } }),
        'original^': JSON.stringify({ package: { version: '0.47.0' } }),
      },
      ancestors: ['reintroduced', 'removal', 'original'],
    })
    reader.log = (cwd, args) => {
      logCalls.push({ cwd, args })
      return { code: 0, stdout: 'reintroduced\nremoval\nother-branch\noriginal\n' }
    }
    reader.isAncestor = (cwd, commit, branchRef) => {
      ancestorCalls.push({ cwd, commit, branchRef })
      return ['reintroduced', 'removal', 'original'].includes(commit)
    }

    expect(mappedVersionCommit('/project', 'main', settings, '0.48.0', reader)).toEqual({
      kind: 'mapped',
      commit: 'reintroduced',
    })
    expect(logCalls).toEqual([
      {
        cwd: '/project',
        args: ['log', '--format=%H', '-S"version": "0.48.0"', 'origin/main', '--', 'package.json'],
      },
    ])
    expect(ancestorCalls).toContainEqual({
      cwd: '/project',
      commit: 'reintroduced',
      branchRef: 'origin/main',
    })
  })

  test('does not map a log hit whose blob does not confirm the version', () => {
    const reader = fakeVersionReader({
      log: { code: 0, stdout: 'removal\n' },
      blobs: {
        removal: JSON.stringify({ package: { version: '0.49.0' } }),
        'removal^': JSON.stringify({ package: { version: '0.48.0' } }),
      },
      ancestors: ['removal'],
    })
    expect(mappedVersionCommit('/project', 'main', settings, '0.48.0', reader)).toEqual({
      kind: 'unmapped',
    })
  })

  test('does not map a confirmed introduction outside the branch ancestry', () => {
    const reader = fakeVersionReader({
      log: { code: 0, stdout: 'other-branch\n' },
      blobs: {
        'other-branch': JSON.stringify({ package: { version: '0.48.0' } }),
        'other-branch^': JSON.stringify({ package: { version: '0.47.0' } }),
      },
    })
    expect(mappedVersionCommit('/project', 'main', settings, '0.48.0', reader)).toEqual({
      kind: 'unmapped',
    })
  })

  test('cannot tell when the git log read fails', () => {
    const reader = fakeVersionReader({ log: { code: 128, stdout: 'ignored' } })
    expect(mappedVersionCommit('/project', 'main', settings, '0.48.0', reader)).toMatchObject({
      kind: 'cannot-tell',
      reason: expect.stringContaining('git log --format=%H'),
      establishingCommand: 'git fetch --all --prune',
    })
  })

  test('cannot tell when the candidate version object is missing', () => {
    const fixture = missingCommitFixture('live-reading-candidate-')
    try {
      expect(
        readLiveVersion(
          { command: 'read-live-version', file: 'package.json', key: 'version' },
          fixture.repo,
          fixture.missing,
          'main',
          () => ({ exitCode: 0, output: '1.0.0\n', timedOut: false }),
        ),
      ).toMatchObject({
        ok: false,
        kind: 'cannot-tell',
        failure: expect.stringContaining(`git ls-tree ${fixture.missing} -- package.json`),
        establishingCommand: 'git fetch --all --prune',
      })
    } finally {
      fixture.cleanup()
    }
  })

  test('keeps an absent candidate version file as invalid output', () => {
    const repository = gitRepository('live-reading-absent-candidate')
    try {
      expect(
        readLiveVersion(
          { command: 'read-live-version', file: 'package.json', key: 'version' },
          repository,
          git(repository, 'rev-parse', 'HEAD'),
          'main',
          () => ({ exitCode: 0, output: '1.0.0\n', timedOut: false }),
        ),
      ).toMatchObject({
        ok: false,
        kind: 'invalid-output',
        failure: 'candidate version is missing or not a string at package.json:version',
      })
    } finally {
      removeGitRepository(repository)
    }
  })

  test('returns the candidate when its served version has no introducing commit', () => {
    const candidate = gitAt(process.cwd(), ['rev-parse', 'HEAD']).stdout.trim()
    const candidateVersion = jsonStringAtPath(
      gitAt(process.cwd(), ['show', `${candidate}:package.json`]).stdout,
      'version',
    )!

    expect(
      readLiveVersion(
        { command: 'read-live-version', file: 'package.json', key: 'version' },
        process.cwd(),
        candidate,
        'branch-with-no-version-introduction',
        () => ({ exitCode: 0, output: `${candidateVersion}\n`, timedOut: false }),
      ),
    ).toEqual({
      ok: true,
      commit: candidate,
      version: candidateVersion,
      candidateVersion,
      matchesCandidate: true,
    })
  })
})
