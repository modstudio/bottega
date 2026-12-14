import { expect, test } from 'bun:test'
import { landingTrunkRef, resolveLandingTrunkTip } from './branch-trunk-tip.ts'

test('a fetched trunk at or ahead of the local trunk supplies the landing proof', () => {
  expect(
    landingTrunkRef('main', {
      remoteTrackingRefExists: true,
      localIsAncestorOfRemote: { kind: 'yes' },
    }),
  ).toBe('origin/main')
})

test('a fetched trunk that does not descend from the local trunk cannot weaken the landing proof', () => {
  expect(
    landingTrunkRef('main', {
      remoteTrackingRefExists: true,
      localIsAncestorOfRemote: { kind: 'no' },
    }),
  ).toBe('main')
})

test('a project without a fetched trunk keeps using its local trunk', () => {
  expect(
    landingTrunkRef('main', {
      remoteTrackingRefExists: false,
      localIsAncestorOfRemote: { kind: 'no' },
    }),
  ).toBe('main')
})

test('the adapter keeps the local trunk when the fetched trunk has diverged', () => {
  const tip = resolveLandingTrunkTip(
    'main',
    (args) => args.at(-1) ?? '',
    () => ({ kind: 'no' }),
  )

  expect(tip).toBe('main^{commit}')
})

test('the adapter names an unknown ancestry fact without reading it as no', () => {
  expect(
    landingTrunkRef('main', {
      remoteTrackingRefExists: true,
      localIsAncestorOfRemote: {
        kind: 'cannot-tell',
        reason: 'the remote object is missing',
        establishingCommand: 'git fetch --all --prune',
      },
    }),
  ).toBe('main')
})
