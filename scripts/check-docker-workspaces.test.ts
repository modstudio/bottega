import { describe, expect, test } from 'bun:test'
import {
  type DockerWorkspaceInputs,
  decideDockerWorkspaces,
  dockerWorkspacesVerdict,
  unparseableCopies,
} from './check-docker-workspaces.ts'

const workspaces = ['alpha', 'nested/beta']
const patch = 'patches/example.patch'
const completeDockerfile = `
FROM oven/bun
COPY package.json bun.lock ./
COPY patches patches
COPY alpha/package.json alpha/package.json
COPY nested/beta/package.json nested/beta/package.json
RUN bun install --frozen-lockfile
COPY . .
`
const completeIgnore = `
*
!alpha/package.json
!nested/beta/package.json
!data.toml
!patches/
`

function inputs(overrides: Partial<DockerWorkspaceInputs> = {}): DockerWorkspaceInputs {
  return {
    workspaces,
    patchedDependencies: [patch],
    dockerfiles: [{ path: 'deploy/Dockerfile', text: completeDockerfile }],
    dockerignore: completeIgnore,
    rootDataImports: ['data.toml'],
    ...overrides,
  }
}

describe('docker workspace decision', () => {
  test('refuses a Dockerfile missing one workspace before install', () => {
    const text = completeDockerfile
      .replace('COPY nested/beta/package.json nested/beta/package.json\n', '')
      .replace(
        'RUN bun install --frozen-lockfile\n',
        'RUN bun install --frozen-lockfile\nCOPY nested/beta/package.json nested/beta/package.json\n',
      )
    expect(
      decideDockerWorkspaces(inputs({ dockerfiles: [{ path: 'deploy/Dockerfile', text }] })),
    ).toEqual([
      'deploy/Dockerfile: missing workspace nested/beta; add before bun install: COPY nested/beta/package.json nested/beta/package.json',
    ])
  })

  test('refuses an allowlist missing one workspace', () => {
    expect(
      decideDockerWorkspaces(
        inputs({ dockerignore: completeIgnore.replace('!nested/beta/package.json\n', '') }),
      ),
    ).toEqual(['.dockerignore: missing workspace nested/beta; add: !nested/beta/package.json'])
  })

  test('refuses an allowlist missing an embedded root data file', () => {
    expect(
      decideDockerWorkspaces(inputs({ dockerignore: completeIgnore.replace('!data.toml\n', '') })),
    ).toEqual(['.dockerignore: missing root data import data.toml; add: !data.toml'])
  })

  test('refuses a later stage missing a workspace copied only in the first stage', () => {
    const text = `${completeDockerfile}
FROM oven/bun
COPY patches patches
COPY alpha/package.json alpha/package.json
RUN bun install --frozen-lockfile
`
    expect(
      decideDockerWorkspaces(inputs({ dockerfiles: [{ path: 'deploy/Dockerfile', text }] })),
    ).toEqual([
      'deploy/Dockerfile:13: missing workspace nested/beta; add before bun install: COPY nested/beta/package.json nested/beta/package.json',
    ])
  })

  test('refuses a Dockerfile missing a patched dependency before install', () => {
    const text = completeDockerfile.replace('COPY patches patches\n', '')
    expect(
      decideDockerWorkspaces(inputs({ dockerfiles: [{ path: 'deploy/Dockerfile', text }] })),
    ).toContain(
      'deploy/Dockerfile:6: missing patched dependency patches/example.patch; add before bun install: COPY patches/example.patch patches/example.patch',
    )
  })

  test('accepts a Dockerfile copying the patches directory before install', () => {
    expect(decideDockerWorkspaces(inputs())).toEqual([])
  })

  test('refuses an allowlist that excludes a patched dependency', () => {
    expect(
      decideDockerWorkspaces(inputs({ dockerignore: completeIgnore.replace('!patches/\n', '') })),
    ).toContain(
      '.dockerignore: excludes patched dependency patches/example.patch; add: !patches/example.patch',
    )
  })
})

describe('unparseable COPY lines', () => {
  test('names a COPY it cannot read into sources, never as no sources', () => {
    const text = [
      'FROM oven/bun',
      'COPY package.json ./',
      'COPY ["package.json"]',
      'COPY [not json] ./',
      'COPY <<EOF /app/file',
      'COPY onlyone',
      'COPY --chown=1:1 a b ./',
      'COPY ["a", "b", "./"]',
    ].join('\n')
    expect(unparseableCopies([{ path: 'deploy/Dockerfile', text }])).toEqual([
      'deploy/Dockerfile:3',
      'deploy/Dockerfile:4',
      'deploy/Dockerfile:5',
      'deploy/Dockerfile:6',
    ])
  })

  test('is empty when every COPY parses', () => {
    expect(
      unparseableCopies([
        { path: 'deploy/Dockerfile', text: 'FROM x\nCOPY a b ./\nRUN bun install' },
      ]),
    ).toEqual([])
  })
})

test('the verdict is unchecked when a COPY line cannot be parsed and refuted by a finding', () => {
  const unparseable = unparseableCopies([{ path: 'deploy/Dockerfile', text: 'COPY onlyone' }])

  expect(unparseable).not.toEqual([])
  expect(dockerWorkspacesVerdict([], unparseable, 1)).toMatchObject({ exit: 77 })
  expect(dockerWorkspacesVerdict(['alpha is not copied'], unparseable, 1)).toMatchObject({
    exit: 1,
  })
  expect(dockerWorkspacesVerdict([], [], 1).exit).toBe(0)
})
