import { afterEach, expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import { getDoc } from '../../test/fixtures/doc-local-read.ts'
import { setDoc } from '../../test/fixtures/docs.ts'
import { installResolvedOverrideRequest } from '../../test/override-install.ts'
import { db } from '../database/db.ts'
import { upsertProject } from '../project/projects.ts'
import { RefusalError } from '../refusal-error.ts'
import { installOverrideRequest } from '../refusal-override/refusal-override-pass.ts'

afterEach(() => installOverrideRequest(null))

test('an over-limit write has a coded refusal and a recorded override passes it', async () => {
  upsertProject({
    recordId: newRecordId(),
    name: 'known',
    path: process.cwd(),
    settings: {},
  })
  const body = Array.from({ length: 601 }, (_, index) => `word${index}`).join(' ')
  const input = {
    scope: 'project',
    subject: 'known',
    slug: 'large-feature',
    title: 'Large feature',
    body,
    kind: 'article' as const,
    form: 'feature' as const,
    audiences: ['technical'] as ['technical'],
    summary: 'A deliberately large feature document.',
  }

  const refused = await setDoc(input).catch((error: unknown) => error)
  expect(refused).toBeInstanceOf(RefusalError)
  expect((refused as RefusalError).refusalDetail).toMatchObject({
    code: 'doc.word-limit',
    condition: expect.stringContaining('feature form limit is 600 words'),
  })
  expect(getDoc('project', 'known', input.slug)).toBeNull()

  installResolvedOverrideRequest({
    code: 'doc.word-limit',
    reason: 'this fixture proves the universal override reaches the document write guard',
    type: 'bypass',
    rulingId: null,
  })
  await expect(setDoc(input)).resolves.toMatchObject({ body })
  expect(db().query('SELECT code, subject_kind, subject_id FROM refusal_override').get()).toEqual({
    code: 'doc.word-limit',
    subject_kind: 'doc',
    subject_id: 'project/known/large-feature',
  })
})

test('clearing a project article form is refused and leaves the stored doc unchanged', async () => {
  upsertProject({
    recordId: newRecordId(),
    name: 'known',
    path: process.cwd(),
    settings: {},
  })
  const created = await setDoc({
    scope: 'project',
    subject: 'known',
    slug: 'formed-article',
    title: 'Formed article',
    body: 'Current prose.',
    kind: 'article',
    form: 'feature',
    audiences: ['technical'],
    summary: 'An article whose form must not be cleared unnoticed.',
  })

  const refused = await setDoc({
    scope: 'project',
    subject: 'known',
    slug: 'formed-article',
    title: 'Formed article',
    form: null,
    body: 'Updated prose.',
    kind: 'article',
    audiences: ['technical'],
    summary: 'An article whose form must not be cleared unnoticed.',
    expectedRevision: created.revision!,
  }).catch((error: unknown) => error)
  expect(refused).toBeInstanceOf(RefusalError)
  expect((refused as RefusalError).refusalDetail).toMatchObject({ code: 'doc.form-missing' })
  expect(getDoc('project', 'known', created.slug)).toMatchObject({
    body: 'Current prose.',
    form: 'feature',
    revision: created.revision,
  })
})

test('a shape override does not pass another introduced lint error', async () => {
  upsertProject({
    recordId: newRecordId(),
    name: 'known',
    path: process.cwd(),
    settings: {},
  })
  const body = [
    'This was called legacy.',
    ...Array.from({ length: 597 }, (_, index) => `word${index}`),
  ].join(' ')
  const input = {
    scope: 'project',
    subject: 'known',
    slug: 'large-invalid-feature',
    title: 'Large invalid feature',
    body,
    kind: 'article' as const,
    form: 'feature' as const,
    audiences: ['technical'] as ['technical'],
    summary: 'A large feature that also introduces a prose lint error.',
  }

  const refusal = await setDoc(input).catch((error: unknown) => error)
  expect(refusal).toBeInstanceOf(RefusalError)
  expect((refusal as RefusalError).refusalDetail.code).toBe('doc.lint')

  installResolvedOverrideRequest({
    code: 'doc.word-limit',
    reason: 'prove the shape override cannot pass the accompanying prose error',
    type: 'bypass',
    rulingId: null,
  })
  const overridden = await setDoc(input).catch((error: unknown) => error)
  expect(overridden).toBeInstanceOf(RefusalError)
  expect((overridden as RefusalError).refusalDetail.code).toBe('doc.lint')
  expect(getDoc('project', 'known', input.slug)).toBeNull()
})
