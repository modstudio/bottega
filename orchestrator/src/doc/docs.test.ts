import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record/schema.ts'
import { getDoc, listDocRevisions, readDocRevision } from '../../test/fixtures/doc-local-read.ts'
import { db } from '../database/db.ts'
import { upsertProject } from '../project/projects.ts'
import { addSubject } from '../subject/subjects.ts'
import { setDocCheckedAgainst } from './doc-checked-against-service.ts'
import { REFERENCE_GENERATOR } from './doc-generator.ts'
import { restoreDoc, setDoc } from './docs.ts'

test('an addressed revision read refuses an id from another document with the history remedy', async () => {
  await setDoc({
    scope: 'global',
    subject: null,
    slug: 'revision-owner',
    title: 'Owner',
    body: 'owned\n',
    delivery: 'demand',
    reason: 'create owner',
  })
  await setDoc({
    scope: 'global',
    subject: null,
    slug: 'revision-other',
    title: 'Other',
    body: 'other\n',
    delivery: 'demand',
    reason: 'create other',
  })
  const id = listDocRevisions('global', null, 'revision-other')[0]!.record_id

  expect(() => readDocRevision('global', null, 'revision-owner', id)).toThrow(
    `revision ${id} does not belong to global/_/revision-owner; run ${PLATFORM_SLUG} doc history global - revision-owner`,
  )
})

test('setDoc refuses a new misspelling but permits one already stored', async () => {
  const misspelling = ['me', 'ida'].join('')
  const slug = 'prose-service-edge'
  await expect(
    setDoc({
      scope: 'global',
      subject: null,
      slug,
      title: 'Service edge',
      body: `We saw the ${misspelling} here.`,
      delivery: 'demand',
      reason: 'test prose refusal',
    }),
  ).rejects.toThrow(`body:\n"${misspelling}"`)
  expect(getDoc('global', null, slug)).toBeNull()

  const created = await setDoc({
    scope: 'global',
    subject: null,
    slug,
    title: 'Service edge',
    body: 'Clean body.',
    delivery: 'demand',
    reason: 'create fixture',
  })
  const prior = `We saw the ${misspelling} here.`
  db().query('UPDATE doc SET body=? WHERE record_id=?').run(prior, created.record_id)
  await expect(
    setDoc({
      scope: 'global',
      subject: null,
      slug,
      title: 'Service edge updated',
      body: `${prior}\n\nClean addition.`,
      delivery: 'demand',
      reason: 'update fixture',
    }),
  ).resolves.toMatchObject({ body: expect.stringContaining('Clean addition.') })
})

test('an addressed revision read applies the requested audience projection', async () => {
  await setDoc({
    scope: 'global',
    subject: null,
    slug: 'revision-audience',
    title: 'Audience',
    body: 'Shared.\n\n:::section{audience="technical"}\nTechnical.\n:::\n\n:::section{audience="internal"}\nInternal.\n:::\n',
    delivery: 'demand',
    audiences: ['technical', 'internal'],
    reason: 'create audience revision',
  })
  const id = listDocRevisions('global', null, 'revision-audience')[0]!.record_id

  const revision = readDocRevision('global', null, 'revision-audience', id, null, 'internal')

  expect(revision.body).toContain('Shared.')
  expect(revision.body).toContain('Internal.')
  expect(revision.body).not.toContain('Technical.')
})

const checkedCommit = '1111111111111111111111111111111111111111'

test('setDocCheckedAgainst records the commit and keeps every other field', async () => {
  upsertProject({ recordId: newRecordId(), name: 'drifted', path: '/w/drifted' })
  const topic = await addSubject({ project: 'drifted', name: 'Topic', definition: 'Topic.' })
  const related = await addSubject({ project: 'drifted', name: 'Related', definition: 'Related.' })
  await setDoc({
    scope: 'project',
    subject: 'drifted',
    slug: 'replacement',
    title: 'Replacement',
    body: 'Replacement prose.\n',
    delivery: 'demand',
    kind: 'article',
    audiences: ['technical'],
    form: 'feature',
    reason: 'create the replacement',
  })
  await setDoc({
    scope: 'project',
    subject: 'drifted',
    slug: 'audited',
    title: 'Audited',
    body: 'Audited prose.\n',
    delivery: 'demand',
    kind: 'article',
    audiences: ['technical'],
    form: 'feature',
    articleSubject: topic.id,
    relatedSubjects: [related.id],
    sourceFiles: ['src/one.ts'],
    summary: 'What the document says.',
    status: 'superseded',
    replacementSlug: 'replacement',
    reason: 'create the audited document',
  })

  const checked = await setDocCheckedAgainst('project', 'drifted', 'audited', checkedCommit, {
    reason: 'record the checked commit',
  })

  const kept = {
    title: 'Audited',
    body: 'Audited prose.\n',
    delivery: 'demand',
    audiences: ['technical'],
    kind: 'article',
    form: 'feature',
    articleSubject: { id: topic.id },
    relatedSubjects: [{ id: related.id }],
    sourceFiles: ['src/one.ts'],
    summary: 'What the document says.',
    status: 'superseded',
    replacement_slug: 'replacement',
    checkedAgainstCommit: checkedCommit,
  }
  expect(checked).toMatchObject(kept)
  expect(getDoc('project', 'drifted', 'audited')).toMatchObject(kept)
})

test('setDocCheckedAgainst refuses an absent document with the listing remedy', async () => {
  upsertProject({ recordId: newRecordId(), name: 'drifted', path: '/w/drifted' })
  await expect(
    setDocCheckedAgainst('project', 'drifted', 'missing', checkedCommit, {
      reason: 'record the checked commit',
    }),
  ).rejects.toThrow(
    `no project/drifted doc "missing" in the active space; use ${PLATFORM_SLUG} doc list --scope project to see what exists`,
  )
})

test('restore with a supplied authoritative read still refuses a generated reference document', async () => {
  upsertProject({
    recordId: newRecordId(),
    name: 'reference-project',
    path: '/tmp/reference-project',
  })
  await setDoc({
    scope: 'project',
    subject: 'reference-project',
    slug: 'reference-restore',
    title: 'Generated reference',
    body: 'Generated.\n',
    delivery: 'demand',
    kind: 'article',
    form: 'reference',
    audiences: ['technical'],
    generator: REFERENCE_GENERATOR,
    reason: 'publish reference fixture',
  })
  const revisionId = listDocRevisions('project', 'reference-project', 'reference-restore')[0]!
    .record_id
  const revision = readDocRevision('project', 'reference-project', 'reference-restore', revisionId)
  await expect(
    restoreDoc('project', 'reference-project', 'reference-restore', revisionId, {
      reason: 'attempt a hand restore',
      suppliedRead: { revision },
    }),
  ).rejects.toThrow('refusing hand write of a generated reference document')
})

test('restore applies forced delivery before checking an oversized stored inject body', async () => {
  const owner = newRecordId()
  const slug = '.agents/reference/oversized-restore.md'
  const created = await setDoc({
    scope: 'canon',
    subject: null,
    owner,
    slug,
    title: 'Reference',
    body: '---\ndescription: Reference\n---\n\n# Reference\n\nInitial body.\n',
    reason: 'create restore fixture',
    allowCanonBootstrap: true,
  })
  await setDoc({
    scope: 'canon',
    subject: null,
    owner,
    slug,
    title: 'Reference update',
    body: '---\ndescription: Reference\n---\n\n# Reference\n\nCurrent body.\n',
    reason: 'update restore fixture',
    expectedRevision: created.revision ?? undefined,
  })
  const revisionId = listDocRevisions('canon', null, slug, owner).at(-1)!.record_id
  const oversized =
    '---\ndescription: Reference\n---\n\n# Reference\n\n' + 'Server information. '.repeat(600)
  db()
    .query('UPDATE doc_revision SET body=?, delivery=? WHERE record_id=?')
    .run(oversized, 'inject', revisionId)
  const revision = readDocRevision('canon', null, slug, revisionId, owner)
  const current = getDoc('canon', null, slug, owner)!

  await expect(
    restoreDoc(
      'canon',
      null,
      slug,
      revisionId,
      {
        reason: 'restore oversized historical reference',
        expectedRevision: current.revision ?? undefined,
        suppliedRead: { revision },
      },
      owner,
    ),
  ).resolves.toMatchObject({ delivery: 'demand', body: oversized })
})
