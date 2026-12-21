import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type AddHostedProject,
  decideProjectAdd,
  decideProjectLandingBranch,
  inferredProjectLandingBranchRegisterRefusal,
} from './project-add-decision.ts'

const memberships = [
  { spaceId: 'space-a', slug: 'alpha', permission: 'write' },
  { spaceId: 'space-b', slug: 'beta', permission: 'write' },
]

describe('decideProjectLandingBranch', () => {
  const path = '/projects/probe'
  const remote = (
    branch: string | null,
    overrides: Partial<{ timedOut: boolean; exitCode: number }> = {},
  ) => ({ branch, timedOut: false, exitCode: branch ? 0 : 1, ...overrides })

  test('a supplied landing branch wins over the remote default', () => {
    expect(
      decideProjectLandingBranch({
        path,
        settings: { trunk: 'develop' },
        gitWorkTree: true,
        remoteDefaultBranch: remote('main'),
      }),
    ).toEqual({ kind: 'branch', trunk: 'develop', source: 'declared' })
  })

  test('the remote default supplies a missing landing branch', () => {
    expect(
      decideProjectLandingBranch({
        path,
        settings: {},
        gitWorkTree: true,
        remoteDefaultBranch: remote('main'),
      }),
    ).toEqual({ kind: 'branch', trunk: 'main', source: 'origin/HEAD' })
  })

  test('a git work tree without origin HEAD is refused with the exact remedy', () => {
    expect(
      decideProjectLandingBranch({
        path,
        settings: {},
        gitWorkTree: true,
        remoteDefaultBranch: remote(null),
      }),
    ).toEqual({
      kind: 'refuse',
      reason:
        `project add refused: cannot infer the landing branch of ${path}: refs/remotes/origin/HEAD is not set\n` +
        `refusal: project.add-landing-branch-uninferable\n` +
        `cleared by: git -C '${path}' remote set-head origin --auto, or pass --settings '{"trunk":"<branch>"}'`,
    })
  })

  test('the missing origin HEAD remedy quotes a path containing a space', () => {
    expect(
      decideProjectLandingBranch({
        path: '/projects/release probe',
        settings: {},
        gitWorkTree: true,
        remoteDefaultBranch: remote(null),
      }),
    ).toEqual({
      kind: 'refuse',
      reason:
        'project add refused: cannot infer the landing branch of /projects/release probe: refs/remotes/origin/HEAD is not set\n' +
        `refusal: project.add-landing-branch-uninferable\n` +
        `cleared by: git -C '/projects/release probe' remote set-head origin --auto, or pass --settings '{"trunk":"<branch>"}'`,
    })
  })

  test('a non-git path without a landing branch is left untouched', () => {
    expect(
      decideProjectLandingBranch({
        path,
        settings: {},
        gitWorkTree: false,
        remoteDefaultBranch: remote(null),
      }),
    ).toEqual({ kind: 'untouched' })
  })

  test('a timed-out remote default probe is refused without claiming the ref is unset', () => {
    expect(
      decideProjectLandingBranch({
        path,
        settings: {},
        gitWorkTree: true,
        remoteDefaultBranch: remote(null, { timedOut: true, exitCode: 128 }),
      }),
    ).toEqual({
      kind: 'refuse',
      reason:
        `project add refused: git probe of refs/remotes/origin/HEAD at ${path} timed out\n` +
        `refusal: project.add-origin-head-probe-failed\n` +
        `cleared by: retry, or pass --settings '{"trunk":"<branch>"}'`,
    })
  })

  test('an inferred landing branch invariant names the declaration remedy', () => {
    expect(inferredProjectLandingBranchRegisterRefusal('probe: branch invariant')).toBe(
      `probe: branch invariant\nrefusal: project.add-inferred-landing-branch-refused\ncleared by: pass --settings '{"trunk":"<branch>"}'`,
    )
  })
})

function hosted(overrides: Partial<AddHostedProject> = {}): AddHostedProject {
  return {
    id: 'project-a',
    name: 'probe',
    spaceId: 'space-a',
    spaceName: 'Alpha',
    keyPrefixes: ['DEV'],
    stack: 'typescript',
    managedContext: true,
    landingBranch: 'main',
    color: null,
    colorDark: null,
    retiredAt: null,
    canon: true,
    settings: { trunk: 'main', keyPrefixes: ['DEV'] },
    ...overrides,
  }
}

describe('decideProjectAdd', () => {
  test('adopts the hosted identity, stack, and settings while retaining local-only settings', () => {
    expect(
      decideProjectAdd({
        name: 'probe',
        requestedStack: 'sniffed-stack',
        stackWasRequested: false,
        requestedSettings: { checks: { spelling: true } },
        hostedProjects: [hosted()],
        memberships,
      }),
    ).toEqual({
      decision: {
        kind: 'adopt',
        recordId: 'project-a',
        recordRevision: null,
        stack: 'typescript',
        settings: {
          trunk: 'main',
          keyPrefixes: ['DEV'],
          checks: { spelling: true },
          space: 'alpha',
        },
        space: 'alpha',
      },
      targetSpace: { id: 'space-a', label: 'alpha' },
    })
  })

  test('refuses requested hosted settings that differ and names every key', () => {
    const decision = decideProjectAdd({
      name: 'probe',
      requestedStack: 'php',
      stackWasRequested: true,
      requestedSettings: { trunk: 'develop', keyPrefixes: ['OTHER'] },
      hostedProjects: [hosted()],
      memberships,
    })
    expect(decision.decision.kind).toBe('refuse')
    if (decision.decision.kind !== 'refuse') return
    expect(decision.decision.reason).toContain('stack, trunk, keyPrefixes')
    expect(decision.decision.reason).toContain(`${PLATFORM_SLUG} project set probe`)
  })

  test('refuses adoption from a server response that predates adoption fields', () => {
    const previousShape = hosted()
    delete previousShape.settings
    delete previousShape.canon

    expect(
      decideProjectAdd({
        name: 'probe',
        requestedStack: null,
        stackWasRequested: false,
        requestedSettings: {},
        hostedProjects: [previousShape],
        memberships,
      }),
    ).toEqual({
      decision: {
        kind: 'refuse',
        reason:
          'the hosted record server predates project adoption; release the record API, then retry',
      },
    })
  })

  test('refuses a retired hosted namesake with the relink remedy', () => {
    const decision = decideProjectAdd({
      name: 'probe',
      requestedStack: null,
      stackWasRequested: false,
      requestedSettings: {},
      hostedProjects: [hosted({ retiredAt: '2026-11-04T12:00:00.000Z' })],
      memberships,
    })
    expect(decision).toEqual({
      decision: {
        kind: 'refuse',
        reason: `hosted project probe is retired in the space; unretire it from a machine that holds it with ${PLATFORM_SLUG} project retire probe --undo, then run ${PLATFORM_SLUG} project relink probe here`,
      },
    })
  })

  test('refuses an ambiguous name and lists its spaces', () => {
    expect(
      decideProjectAdd({
        name: 'probe',
        requestedStack: null,
        stackWasRequested: false,
        requestedSettings: {},
        hostedProjects: [hosted(), hosted({ id: 'project-b', spaceId: 'space-b' })],
        memberships,
      }),
    ).toEqual({
      decision: {
        kind: 'refuse',
        reason:
          'hosted project "probe" exists in multiple record spaces: alpha, beta; choose one with --space <id-or-slug>',
      },
    })
  })

  test('selects one matching membership by space slug', () => {
    expect(
      decideProjectAdd({
        name: 'probe',
        requestedStack: null,
        stackWasRequested: false,
        requestedSettings: {},
        selectedSpace: 'beta',
        hostedProjects: [hosted(), hosted({ id: 'project-b', spaceId: 'space-b' })],
        memberships,
      }),
    ).toMatchObject({
      decision: { kind: 'adopt', recordId: 'project-b', space: 'beta' },
      targetSpace: { id: 'space-b', label: 'beta' },
    })
  })

  test('mints unchanged when the name is absent and carries an explicit destination', () => {
    expect(
      decideProjectAdd({
        name: 'new-project',
        requestedStack: 'typescript',
        stackWasRequested: true,
        requestedSettings: { checks: { spelling: true } },
        selectedSpace: 'space-b',
        hostedProjects: [hosted()],
        memberships,
      }),
    ).toEqual({
      decision: {
        kind: 'mint',
        settings: { checks: { spelling: true }, space: 'beta' },
      },
      targetSpace: { id: 'space-b', label: 'beta' },
    })
  })

  test('refuses a name hosted in another space and absent from the requested one', () => {
    const result = decideProjectAdd({
      name: 'probe',
      requestedStack: null,
      stackWasRequested: false,
      requestedSettings: {},
      selectedSpace: 'beta',
      hostedProjects: [hosted()],
      memberships,
    })
    expect(result.decision.kind).toBe('refuse')
    const reason = (result.decision as { reason: string }).reason
    expect(reason).toContain('"probe"')
    expect(reason).toContain('alpha')
    expect(reason).toContain('beta')
    expect(reason).toContain(`${PLATFORM_SLUG} project list --json`)
    expect(reason).toContain("--name 'probe' --space 'alpha'")
  })

  test('resolves a case-insensitive space id to its membership instead of the active space', () => {
    expect(
      decideProjectAdd({
        name: 'new-project',
        requestedStack: 'typescript',
        stackWasRequested: true,
        requestedSettings: {},
        selectedSpace: 'SPACE-B',
        hostedProjects: [hosted()],
        memberships,
      }),
    ).toEqual({
      decision: { kind: 'mint', settings: { space: 'beta' } },
      targetSpace: { id: 'space-b', label: 'beta' },
    })
  })

  test('refuses to mint without a declared space even when an active space exists', () => {
    expect(
      decideProjectAdd({
        name: 'new-project',
        requestedStack: null,
        stackWasRequested: false,
        requestedSettings: {},
        hostedProjects: [],
        memberships,
      }),
    ).toEqual({
      decision: {
        kind: 'refuse',
        reason: 'project add requires a record space; retry with --space <id-or-slug>',
      },
    })
  })
})
