import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { admissionDecision, emptyCreateRefusal, type PullRequestChange } from './pr-admission.ts'
import { emptyPrePushRefusal } from './pr-pushed-tip.ts'

function emptyChange(): PullRequestChange {
  return {
    project: {
      name: 'fixture',
      path: '/path/that/must/not/be-read',
      settings: { trunk: 'main' },
    },
    branch: 'DEV-2350-empty',
    tip: '0123456789abcdef',
    base: '0123456789abcdef',
  } as PullRequestChange
}

async function emptyAdmissionForTest(change: PullRequestChange) {
  const admission = await admissionDecision(
    change,
    new Proxy(
      {},
      {
        get() {
          throw new Error('database must not be read for an empty change')
        },
      },
    ) as never,
  )
  if (admission.kind !== 'empty') throw new Error('expected an empty admission')
  return admission
}

test('create refuses an empty admission with its own remedy', async () => {
  const change = emptyChange()
  expect(emptyCreateRefusal(change, await emptyAdmissionForTest(change))).toBe(
    `refusing pull request for DEV-2350-empty at 0123456789abcdef: DEV-2350-empty resolves to 01234567, which is already on main, so there is no change to review; refusal: pull-request.create-head-empty; cleared by: commit the change to DEV-2350-empty, then ${PLATFORM_SLUG} pr create`,
  )
})

test('pre-push refuses an empty admission with its own remedy', async () => {
  const change = emptyChange()
  expect(emptyPrePushRefusal(change, await emptyAdmissionForTest(change))).toEqual({
    known: true,
    complete: false,
    infrastructureError: null,
    refusal:
      'refusing push of DEV-2350-empty at 0123456789abcdef: DEV-2350-empty resolves to 01234567, which is already on main, so there is no change to review; refusal: pull-request.push-head-empty; cleared by: commit the change to DEV-2350-empty before pushing it',
    pendingIntent: false,
    overrideId: null,
  })
})
