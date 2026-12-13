import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  alreadyLiveReleaseDecision,
  checkoutReleaseDecision,
  ciDeployWaitDecision,
  ciDeployWaitOutcome,
  forwardReleaseDecision,
  RELEASE_CHECKOUT_DIRTY_REFUSAL,
  releaseAncestryFromExitCode,
  releaseCapturedText,
  releaseCheckoutOutcomeDecision,
  releaseCheckoutTransitionDecision,
  releaseCommandEnvironment,
  releaseLockDecision,
  releaseProcessEnvironment,
  releaseReasonDecision,
  releaseRowProvesCandidate,
  releaseRungProofRefusal,
  releaseRungsDriftDecision,
  releaseRuntimeConfigGuardDecision,
  releaseTagVersionDecision,
  selectReleaseRung,
  tagRungLiveDecision,
  trunkFreshnessDecision,
  unprovableReleaseRungMessage,
} from './release-decision.ts'

describe('release tag rung liveness', () => {
  const base = {
    rung: 'hosted-hub',
    tagCommit: 'e35bebce5f9b',
    probe: { commit: '19c5bce3d18c' },
    liveContainsTag: false,
    tagContainsLive: true,
    requiringPaths: [] as string[],
  }

  test('passes when live contains the tag', () => {
    expect(tagRungLiveDecision({ ...base, liveContainsTag: true })).toEqual({ ok: true })
  })

  test('passes when live is an ancestor with no requiring path', () => {
    expect(tagRungLiveDecision(base)).toEqual({ ok: true })
  })

  test('reproduces the v0.5.13 refusal when an ancestor has a requiring path', () => {
    const decision = tagRungLiveDecision({ ...base, requiringPaths: ['package.json'] })
    if (decision.ok) throw new Error('expected a release-tag refusal')
    expect(decision.message).toContain('hosted-hub')
    expect(decision.message).toContain('19c5bce3d18c')
    expect(decision.message).toContain('package.json')
    expect(decision.message).toContain(
      `${PLATFORM_SLUG} release run ${PLATFORM_SLUG} --rung hosted-hub`,
    )
    expect(decision.message).toContain(`${PLATFORM_SLUG} pr merge <number> --release-required`)
  })

  test('refuses a diverged live commit', () => {
    const decision = tagRungLiveDecision({ ...base, tagContainsLive: false })
    if (decision.ok) throw new Error('expected a diverged-live refusal')
    expect(decision.message).toContain('unrelated to or diverged')
  })

  test.each([
    ['probe failure', 'live command failed (exit 22): unavailable'],
    ['non-commit output', 'live command did not print one full commit sha: "not-a-commit"'],
  ])('refuses %s', (_case, error) => {
    const decision = tagRungLiveDecision({ ...base, probe: { error } })
    if (decision.ok) throw new Error('expected a live-probe refusal')
    expect(decision.message).toContain(error)
    expect(decision.message).toContain('live commit unknown')
  })
})

describe('release rung snapshot drift', () => {
  const tracked = {
    rungs: [
      {
        name: 'hosted-api',
        branch: 'main',
        live: 'read hosted api',
        requiredWhenChanged: ['orchestrator/deploy/api/**'],
        entryPoints: ['orchestrator/src/record/record-api-server.ts'],
        onDemand: true,
      },
    ],
  }

  test('accepts equal register and tracked rungs', () => {
    expect(releaseRungsDriftDecision(tracked, { ok: true, rungs: tracked }).status).toBe('match')
  })

  test('refuses a differing field and names the generator', () => {
    const edited = {
      rungs: tracked.rungs.map((rung) => ({ ...rung, branch: 'release' })),
    }
    const decision = releaseRungsDriftDecision(edited, { ok: true, rungs: tracked })
    expect(decision.status).toBe('different')
    expect(decision.message).toContain(`${PLATFORM_SLUG} release rungs --write`)
  })

  test('reports that an unreadable register was not compared', () => {
    expect(releaseRungsDriftDecision(tracked, { ok: false, error: 'store missing' })).toEqual({
      status: 'unverified',
      message:
        'release rungs comparison was not run because the project register could not be read: store missing',
    })
  })
})

describe('release binary runtime-config guard', () => {
  test('skips a missing local Bun only without the marker', () => {
    expect(releaseRuntimeConfigGuardDecision(null, '1.4.4', false)).toEqual({
      action: 'skip',
      message:
        'release binary runtime-config guard skipped: no bun was found on PATH; .github/workflows/release.yml runs it with the pinned Bun',
    })
  })

  test('fails with a coded refusal when the marker requires a missing local Bun', () => {
    expect(releaseRuntimeConfigGuardDecision(null, '1.4.4', true)).toEqual({
      action: 'fail',
      message:
        'release binary runtime-config guard requires pinned Bun 1.4.4, but no bun was found on PATH\nrefusal: release.pinned-bun-missing\ncleared by: install the Bun named in .bun-version (1.4.4) and retry',
    })
  })

  test('runs with the pinned Bun whether or not the marker is set', () => {
    expect(releaseRuntimeConfigGuardDecision('1.4.4', '1.4.4', false)).toEqual({
      action: 'run',
    })
    expect(releaseRuntimeConfigGuardDecision('1.4.4', '1.4.4', true)).toEqual({
      action: 'run',
    })
  })

  test('skips an unpinned local Bun only without the marker', () => {
    expect(releaseRuntimeConfigGuardDecision('1.4.5', '1.4.4', false)).toEqual({
      action: 'skip',
      message:
        'release binary runtime-config guard skipped: local Bun 1.4.5 does not match pinned Bun 1.4.4; .github/workflows/release.yml runs it with the pinned Bun',
    })
  })

  test('fails closed when the marker requires the pinned Bun', () => {
    expect(releaseRuntimeConfigGuardDecision('1.4.5', '1.4.4', true)).toEqual({
      action: 'fail',
      message:
        'release binary runtime-config guard requires pinned Bun 1.4.4, received local Bun 1.4.5\nrefusal: release.pinned-bun-required\ncleared by: install the Bun named in .bun-version (1.4.4) and retry',
    })
  })
})

describe('CI deploy live wait', () => {
  test('matches when the live commit contains the candidate', () => {
    expect(
      ciDeployWaitDecision({ candidateIsLiveAncestor: true, elapsedMs: 30_000, waitMs: 30_000 }),
    ).toBe('matched')
  })

  test('keeps waiting before the deadline', () => {
    expect(
      ciDeployWaitDecision({ candidateIsLiveAncestor: false, elapsedMs: 29_999, waitMs: 30_000 }),
    ).toBe('keep-waiting')
  })

  test('times out at the deadline', () => {
    expect(
      ciDeployWaitDecision({ candidateIsLiveAncestor: false, elapsedMs: 30_000, waitMs: 30_000 }),
    ).toBe('timed-out')
  })

  test('maps a match to successful ledger and release fields', () => {
    expect(
      ciDeployWaitOutcome({
        decision: 'matched',
        rung: 'production',
        candidate: 'candidate',
        live: 'live',
        elapsedMs: 30_000,
      }),
    ).toEqual({
      ledgerResult: {
        exitCode: 0,
        output: 'live commit live contains CI release candidate candidate after 30 seconds',
      },
      outputTail: 'live commit live contains CI release candidate candidate after 30 seconds',
      liveAfter: 'live',
      liveMatchesCandidate: true,
      warning: null,
    })
  })

  test('maps a timeout to failed ledger and release fields naming the wait', () => {
    const outcome = ciDeployWaitOutcome({
      decision: 'timed-out',
      rung: 'production',
      candidate: 'candidate',
      live: 'old-live',
      elapsedMs: 30 * 60 * 1_000,
    })

    expect(outcome).toEqual({
      ledgerResult: {
        exitCode: 1,
        output:
          'timed out after 1800 seconds waiting for rung production live commit to contain CI release candidate candidate',
      },
      outputTail:
        'timed out after 1800 seconds waiting for rung production live commit to contain CI release candidate candidate',
      liveAfter: 'old-live',
      liveMatchesCandidate: false,
      warning: null,
    })
  })
})

test('an unprovable rung names the complete register remedy', () => {
  expect(
    unprovableReleaseRungMessage(PLATFORM_SLUG, 'fixture', 'production', 'master', [
      { name: 'staging', branch: 'develop', deploy: 'deploy staging' },
      { name: 'production', branch: 'master' },
    ]),
  ).toBe(
    `release rung production declares neither a deploy command nor a live probe and cannot be proved; declare live or liveVersion so its probe prints the commit the running deployment was built from, not a reachability check, with: ${PLATFORM_SLUG} project set fixture --settings '{"release":{"rungs":[{"name":"staging","branch":"develop","deploy":"deploy staging"},{"name":"production","branch":"master","live":"<command that prints the deployed commit sha>"}]}}', then retry`,
  )
})

test('a deploy-only rung names the complete live-probe remedy', () => {
  const rungs = [{ name: 'production', branch: 'master', deploy: 'dispatch production' }]
  expect(releaseRungProofRefusal(PLATFORM_SLUG, 'fixture', 'production', 'master', rungs)).toBe(
    `release rung production declares a deploy command but no live probe and cannot be proved; declare live or liveVersion so its probe prints the commit the running deployment was built from, not a reachability check, with: ${PLATFORM_SLUG} project set fixture --settings '{"release":{"rungs":[{"name":"production","branch":"master","deploy":"dispatch production","live":"<command that prints the deployed commit sha>"}]}}', then retry`,
  )
})

test('a liveVersion rung passes the release-target proof guard', () => {
  const rungs = [
    {
      name: 'production',
      branch: 'master',
      liveVersion: { command: 'npm view fixture version', file: 'package.json', key: 'version' },
    },
  ]
  expect(
    releaseRungProofRefusal(PLATFORM_SLUG, 'fixture', 'production', 'master', rungs),
  ).toBeNull()
})

test('an undeclared required rung names a register remedy that declares it', () => {
  expect(
    unprovableReleaseRungMessage(PLATFORM_SLUG, 'fixture', 'production', 'master', [
      { name: 'staging', branch: 'develop', deploy: 'deploy staging' },
    ]),
  ).toBe(
    `release rung production is required but the register does not declare it; declare it in release.rungs with its branch and a live probe through ${PLATFORM_SLUG} project set fixture --settings '{"release":{"rungs":[{"name":"staging","branch":"develop","deploy":"deploy staging"},{"name":"production","branch":"master","live":"<command that prints the deployed commit sha>"}]}}', then retry`,
  )
})

describe('release ledger row proof', () => {
  const noLiveMatch = {
    exit_code: 0,
    live_matches_candidate: null,
    candidate_commit: 'deployed',
  }

  test('a row without a live match does not prove the deployed commit', () => {
    expect(releaseRowProvesCandidate(noLiveMatch, 'deployed')).toBe(false)
  })

  test('a successful row for another commit does not prove the deployed commit', () => {
    expect(releaseRowProvesCandidate(noLiveMatch, 'different')).toBe(false)
  })

  test('a live rung is proved by a matching row at the deployed commit', () => {
    expect(
      releaseRowProvesCandidate({ ...noLiveMatch, live_matches_candidate: 1 }, 'deployed'),
    ).toBe(true)
  })
})

test('identifies the release to its deploy command', () => {
  expect(releaseCommandEnvironment('project-name', 'hosted-api', 'abc123', false)).toEqual({
    BOTTEGA_RELEASE_PROJECT: 'project-name',
    BOTTEGA_RELEASE_RUNG: 'hosted-api',
    BOTTEGA_RELEASE_COMMIT: 'abc123',
  })
  expect(releaseCommandEnvironment('project-name', 'hosted-api', 'abc123', true)).toEqual({
    BOTTEGA_RELEASE_PROJECT: 'project-name',
    BOTTEGA_RELEASE_RUNG: 'hosted-api',
    BOTTEGA_RELEASE_COMMIT: 'abc123',
    BOTTEGA_RELEASE_ROLLBACK: '1',
  })
})

test('release variables reach only the deploy environment', () => {
  const stale = {
    BOTTEGA_RELEASE_PROJECT: 'stale-project',
    BOTTEGA_RELEASE_RUNG: 'stale-rung',
    BOTTEGA_RELEASE_COMMIT: 'stale-commit',
    BOTTEGA_RELEASE_ROLLBACK: '1',
    UNRELATED: 'kept',
  }
  expect(releaseProcessEnvironment(stale)).toEqual({ UNRELATED: 'kept' })
  expect(
    releaseProcessEnvironment(
      stale,
      releaseCommandEnvironment('project-name', 'rung', 'commit', false),
    ),
  ).toEqual({
    UNRELATED: 'kept',
    BOTTEGA_RELEASE_PROJECT: 'project-name',
    BOTTEGA_RELEASE_RUNG: 'rung',
    BOTTEGA_RELEASE_COMMIT: 'commit',
  })
})

test('maps git ancestry exit codes to three-valued release ancestry', () => {
  expect(releaseAncestryFromExitCode(0)).toBe(true)
  expect(releaseAncestryFromExitCode(1)).toBe(false)
  expect(releaseAncestryFromExitCode(128)).toBeNull()
})

const level = {
  returnToTrunkCommand: 'git -C /projects/example switch main',
  branch: 'main',
  requiredBranch: 'main',
  trunk: 'main',
  dirty: false,
  head: 'b'.repeat(40),
  remoteHead: 'b'.repeat(40),
  ahead: 0,
  behind: 0,
}

test('release tag version accepts a match and refuses a mismatch', () => {
  expect(releaseTagVersionDecision('0.2.0', 'v0.2.0')).toEqual({ ok: true })
  expect(releaseTagVersionDecision('0.1.0', 'v0.2.0')).toEqual({
    ok: false,
    message:
      'reported version 0.1.0 does not match release tag v0.2.0; change package.json before tagging',
  })
  expect(releaseTagVersionDecision('0.2.0', 'release-0.2.0')).toEqual({
    ok: false,
    message: 'release tag release-0.2.0 must match v*',
  })
})

describe('release checkout', () => {
  test('allows a clean level checkout', () =>
    expect(checkoutReleaseDecision(level)).toEqual({ ok: true }))
  test('refuses behind', () =>
    expect(checkoutReleaseDecision({ ...level, behind: 1, head: 'a'.repeat(40) })).toMatchObject({
      ok: false,
      message: expect.stringContaining('behind'),
    }))
  test('refuses ahead', () =>
    expect(checkoutReleaseDecision({ ...level, ahead: 1, head: 'c'.repeat(40) })).toMatchObject({
      ok: false,
      message: expect.stringContaining('ahead'),
    }))
  test('refuses dirty', () =>
    expect(checkoutReleaseDecision({ ...level, dirty: true })).toMatchObject({
      ok: false,
      message: expect.stringContaining('dirty'),
    }))
  test('refuses another branch', () =>
    expect(checkoutReleaseDecision({ ...level, branch: 'develop' })).toEqual({
      ok: false,
      message:
        'the release did not move the registered main checkout; it is on develop, not its landing branch main; run git -C /projects/example switch main, then retry',
    }))
})

describe('release checkout transition', () => {
  test('keeps a same-branch release on trunk without a switch or restore', () =>
    expect(
      releaseCheckoutTransitionDecision({
        returnToTrunkCommand: 'git -C /projects/example switch main',
        current: 'main',
        trunk: 'main',
        rungBranch: 'main',
        dirty: false,
      }),
    ).toEqual({
      ok: true,
      switchToRung: false,
      fastForward: false,
      restoreToTrunk: false,
    }))

  test('does not move a same-branch release whose checkout is off trunk', () =>
    expect(
      releaseCheckoutTransitionDecision({
        returnToTrunkCommand: 'git -C /projects/example switch main',
        current: 'develop',
        trunk: 'main',
        rungBranch: 'main',
        dirty: false,
      }),
    ).toEqual({
      ok: true,
      switchToRung: false,
      fastForward: false,
      restoreToTrunk: false,
    }))

  test('switches a clean landing branch to the rung and restores it', () =>
    expect(
      releaseCheckoutTransitionDecision({
        returnToTrunkCommand: 'git -C /projects/example switch develop',
        current: 'develop',
        trunk: 'develop',
        rungBranch: 'master',
        dirty: false,
      }),
    ).toEqual({ ok: true, switchToRung: true, fastForward: true, restoreToTrunk: true }))

  test('heals a clean checkout already left on the rung', () =>
    expect(
      releaseCheckoutTransitionDecision({
        returnToTrunkCommand: 'git -C /projects/example switch develop',
        current: 'master',
        trunk: 'develop',
        rungBranch: 'master',
        dirty: false,
      }),
    ).toEqual({ ok: true, switchToRung: false, fastForward: true, restoreToTrunk: true }))

  test('refuses a dirty checkout when it would need switching and restoration', () =>
    expect(
      releaseCheckoutTransitionDecision({
        returnToTrunkCommand: 'git -C /projects/example switch develop',
        current: 'develop',
        trunk: 'develop',
        rungBranch: 'master',
        dirty: true,
      }),
    ).toEqual({
      ok: false,
      message: RELEASE_CHECKOUT_DIRTY_REFUSAL,
    }))

  test('refuses another branch with the landing-branch remedy', () =>
    expect(
      releaseCheckoutTransitionDecision({
        returnToTrunkCommand: 'git -C /projects/example switch develop',
        current: 'feature',
        trunk: 'develop',
        rungBranch: 'master',
        dirty: false,
      }),
    ).toEqual({
      ok: false,
      message:
        'registered main checkout is on feature, not its landing branch develop; run git -C /projects/example switch develop, then retry',
    }))

  test('names detached HEAD when no current branch is reported', () =>
    expect(
      releaseCheckoutTransitionDecision({
        returnToTrunkCommand: 'git -C /projects/example switch develop',
        current: '',
        trunk: 'develop',
        rungBranch: 'master',
        dirty: false,
      }),
    ).toEqual({
      ok: false,
      message:
        'registered main checkout is on detached HEAD, not its landing branch develop; run git -C /projects/example switch develop, then retry',
    }))
})

describe('forward-only release', () => {
  test('allows containment', () =>
    expect(
      forwardReleaseDecision({ candidate: 'new', live: 'old', liveIsAncestor: true }),
    ).toMatchObject({ ok: true, rollback: false }))
  test('allows rollback with reason', () =>
    expect(
      forwardReleaseDecision({
        candidate: 'old',
        live: 'new',
        liveIsAncestor: false,
        rollbackReason: 'incident',
      }),
    ).toEqual({ ok: true, rollback: true, reason: 'incident', baseline: false }))
  test('allows first release as baseline', () =>
    expect(forwardReleaseDecision({ candidate: 'new', live: null, liveIsAncestor: null })).toEqual({
      ok: true,
      rollback: false,
      reason: null,
      baseline: true,
    }))
  test('refuses unknown ancestry without a rollback reason', () =>
    expect(
      forwardReleaseDecision({ candidate: 'new', live: 'unknown', liveIsAncestor: null }),
    ).toEqual({
      ok: false,
      message:
        'cannot determine whether live commit unknown is an ancestor of new; fetch unknown into the registered checkout, then retry',
    }))
  test('refuses unknown ancestry with a rollback reason', () =>
    expect(
      forwardReleaseDecision({
        candidate: 'new',
        live: 'unknown',
        liveIsAncestor: null,
        rollbackReason: 'incident',
      }),
    ).toEqual({
      ok: false,
      message:
        'cannot determine whether live commit unknown is an ancestor of new; fetch unknown into the registered checkout, then retry',
    }))
})

describe('release freshness against trunk', () => {
  const facts = {
    trunk: 'develop',
    rungBranch: 'master',
    candidateTrunkBase: 'base-a',
    previousTrunkBase: 'base-a',
    commitsBehind: 337,
    rollback: false,
  }

  test('nothing promoted since the last release refuses with the promotion remedy', () =>
    expect(trunkFreshnessDecision(facts)).toEqual({
      ok: false,
      refusal: {
        code: 'release.behind-trunk',
        condition:
          'release refused: develop trunk base base-a is unchanged since the last successful master release; develop has 337 commits beyond that shared base not promoted into master; promote develop into master, then retry, or, for an intentional hotfix, pass --behind-trunk "<reason>" to deploy master as it is',
        remedies: [],
      },
    }))

  test('a promotion followed by more trunk work is allowed and retains the lag', () =>
    expect(trunkFreshnessDecision({ ...facts, candidateTrunkBase: 'base-b' })).toEqual({
      ok: true,
      overrideReason: null,
    }))

  test('a baseline is allowed', () =>
    expect(trunkFreshnessDecision({ ...facts, previousTrunkBase: null })).toEqual({
      ok: true,
      overrideReason: null,
    }))

  test('an override allows an otherwise refused release and normalizes its reason', () =>
    expect(trunkFreshnessDecision({ ...facts, overrideReason: ' intentional hotfix ' })).toEqual({
      ok: true,
      overrideReason: 'intentional hotfix',
    }))

  test('a rollback skips freshness while retaining the trunk facts', () =>
    expect(trunkFreshnessDecision({ ...facts, rollback: true })).toEqual({
      ok: true,
      overrideReason: null,
    }))
})

describe('release text policy', () => {
  test('redacts secret-shaped captured output without dropping surrounding text', () =>
    expect(
      releaseCapturedText(`failed token=credential\n${'ordinary trailing output\n'.repeat(2)}`),
    ).toBe(`failed [withheld: assignment]\n${'ordinary trailing output\n'.repeat(2)}`))

  test('keeps ordinary captured output', () =>
    expect(releaseCapturedText('deploying revision abc123\ndone')).toBe(
      'deploying revision abc123\ndone',
    ))

  test('refuses secret-shaped release reasons with the flag name', () => {
    expect(releaseReasonDecision('rollback', 'credential', true)).toEqual({
      ok: false,
      message: expect.stringContaining('restate the reason without the credential'),
    })
    expect(releaseReasonDecision('behind-trunk', 'credential', true)).toEqual({
      ok: false,
      message: expect.stringContaining('behind-trunk reason'),
    })
  })

  test('refuses an empty redeploy reason', () => {
    expect(releaseReasonDecision('redeploy', ' ', false)).toEqual({
      ok: false,
      message: expect.stringContaining('redeploy reason must be non-empty'),
    })
  })
})

describe('release checkout outcome', () => {
  test('keeps a clean body result unchanged', () =>
    expect(
      releaseCheckoutOutcomeDecision({ failure: null, warning: null, restoreWarning: null }),
    ).toEqual({ ok: true, warning: null }))

  test('keeps a body failure when restoration succeeds', () =>
    expect(
      releaseCheckoutOutcomeDecision({
        failure: 'deploy failed',
        warning: null,
        restoreWarning: null,
      }),
    ).toEqual({ ok: false, message: 'deploy failed' }))

  test('adds a restore failure to a successful body warning', () =>
    expect(
      releaseCheckoutOutcomeDecision({
        failure: null,
        warning: 'live probe failed',
        restoreWarning: 'restore failed',
      }),
    ).toEqual({ ok: true, warning: 'live probe failed; restore failed' }))

  test('fails a completed release when the restored checkout breaches its invariant', () =>
    expect(
      releaseCheckoutOutcomeDecision({
        failure: null,
        warning: null,
        restoreWarning: null,
        restoreBreach: 'checkout is dirty; restore it',
      }),
    ).toEqual({
      ok: false,
      message: 'release steps completed; checkout is dirty; restore it',
    }))

  test('adds a restore failure after the original body failure', () =>
    expect(
      releaseCheckoutOutcomeDecision({
        failure: 'deploy failed',
        warning: null,
        restoreWarning: 'restore failed',
      }),
    ).toEqual({ ok: false, message: 'deploy failed; restore failed' }))
})

describe('already-live release decision', () => {
  test.each([
    ['candidate is observed live', 'live', true, 0, undefined, undefined, true, false],
    ['landing branch is ahead', 'live', true, 2, undefined, undefined, true, true],
    ['candidate is not observed live', 'live', false, 0, undefined, undefined, false, false],
    ['live commit is unknown', null, true, 0, undefined, undefined, false, false],
    ['redeploy was requested', 'live', true, 0, 'repair deploy', undefined, false, false],
    ['rollback was requested', 'live', true, 0, undefined, 'deliberate rollback', false, false],
  ] as const)(
    '%s',
    (_label, liveCommit, candidateIsLiveAncestor, commitsBehindTrunk, redeployReason, rollbackReason, alreadyLive, landingAhead) => {
      expect(
        alreadyLiveReleaseDecision({
          liveCommit,
          candidateIsLiveAncestor,
          commitsBehindTrunk,
          redeployReason,
          rollbackReason,
        }),
      ).toEqual({ alreadyLive, landingAhead })
    },
  )
})

test('release lock names its holder', () => {
  expect(releaseLockDecision({ session: 'session-1', since: '2026-10-01T12:00:00Z' })).toEqual({
    ok: false,
    message: expect.stringContaining('session session-1'),
  })
})

test('selects an on-demand rung by name without changing default selection', () => {
  const rungs = [
    { name: 'production', deploy: 'deploy production' },
    { name: 'hosted', deploy: 'deploy hosted', onDemand: true },
  ]

  expect(selectReleaseRung(rungs, 'hosted')).toEqual(rungs[1]!)
  expect(selectReleaseRung(rungs)).toMatchObject({ refusal: expect.stringContaining('--rung') })
})
