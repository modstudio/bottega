import { expect, test } from 'bun:test'
import { setDoc } from '../../test/fixtures/docs.ts'
import { installResolvedOverrideRequest } from '../../test/override-install.ts'
import { db } from '../database/db.ts'
import { installOverrideRequest } from '../refusal-override/refusal-override-pass.ts'

test('an oversized inject doc refuses naming the entry form, and the entry passes it and records the doc as subject', async () => {
  const doc = {
    scope: 'job' as const,
    subject: 'understand',
    slug: 'inject-forced',
    title: 'Forced',
    body: 'x'.repeat(9 * 1024),
    delivery: 'inject' as const,
  }
  const refused = await setDoc(doc).catch((error: unknown) => error)
  expect((refused as Error).message).toContain('--override doc.oversized-inject')
  installResolvedOverrideRequest({
    code: 'doc.oversized-inject',
    reason: 'operator override',
    type: 'bypass',
    rulingId: null,
  })
  let forced: Awaited<ReturnType<typeof setDoc>>
  try {
    forced = await setDoc(doc)
  } finally {
    installOverrideRequest(null)
  }
  expect(forced.delivery).toBe('inject')
  expect(
    db().query("SELECT subject_id FROM refusal_override WHERE code='doc.oversized-inject'").all(),
  ).toEqual([{ subject_id: 'job/understand/inject-forced' }])
})
