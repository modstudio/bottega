import { describe, expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import { setDoc } from '../../test/fixtures/docs.ts'
import { db } from '../database/db.ts'
import { upsertProject } from '../project/projects.ts'
import { getDocForAudienceStore, getDocStore, listDocMetadataStore } from './doc-read-store.ts'

describe('document read store', () => {
  test('omitted subjects resolve only a unique slug in the scope', async () => {
    for (const name of ['first-project', 'second-project']) {
      upsertProject({
        recordId: newRecordId(),
        name,
        path: `/fixture/${name}`,
        settings: {},
      })
    }
    const resume = (project: string) =>
      `---\nstatus: open\nepic: DEV-1504\nproject: ${project}\nwritten: 2026-10-21T12:00:00.000Z\n---\n\nNEXT ACTION: continue\n`
    await setDoc({
      scope: 'resume',
      subject: 'first-project',
      slug: 'unique-brief',
      title: 'Unique brief',
      body: resume('first-project'),
    })
    expect(getDocStore('resume', undefined, 'unique-brief')).toMatchObject({
      subject: 'first-project',
      body: resume('first-project'),
    })

    await setDoc({
      scope: 'resume',
      subject: 'first-project',
      slug: 'shared-brief',
      title: 'First shared brief',
      body: resume('first-project'),
    })
    await setDoc({
      scope: 'resume',
      subject: 'second-project',
      slug: 'shared-brief',
      title: 'Second shared brief',
      body: resume('second-project'),
    })
    expect(() => getDocStore('resume', undefined, 'shared-brief')).toThrow(
      'several resume docs "shared-brief" match subjects: first-project, second-project; pass subject',
    )
    expect(getDocStore('resume', undefined, 'absent-brief')).toBeNull()
  })

  test('audience reads project sections while author reads retain marks', async () => {
    const body = 'Everyone.\n:::section{audience="internal"}\nPrivate margin.\n:::\nAfter.'
    const created = await setDoc({
      scope: 'global',
      subject: null,
      slug: 'sectioned',
      title: 'Sectioned',
      body,
      delivery: 'demand',
      audiences: ['internal', 'customer'],
      reason: 'exercise audience sections',
    })
    expect(getDocStore('global', null, created.slug)?.body).toBe(body)
    expect(getDocForAudienceStore('global', null, created.slug, 'customer')?.body).toBe(
      'Everyone.\nAfter.',
    )
    expect(getDocForAudienceStore('global', null, created.slug, 'internal')?.body).toContain(
      'Private margin.',
    )
    expect(listDocMetadataStore({ audience: 'customer', bodyMatch: 'Private margin' })).toEqual([])
    expect(
      listDocMetadataStore({ audience: 'internal', bodyMatch: 'Private margin' }),
    ).toHaveLength(1)
    expect(listDocMetadataStore({ audience: 'customer' })).toContainEqual(
      expect.objectContaining({
        slug: created.slug,
        summary: 'Everyone. After.',
        summarySource: 'derived',
      }),
    )
    await expect(
      setDoc({
        scope: 'global',
        subject: null,
        slug: created.slug,
        title: created.title,
        body,
        audiences: ['customer'],
        reason: 'orphan the internal section',
        expectedRevision: created.revision!,
      }),
    ).rejects.toThrow('document does not list')
  })
})

describe('document reads by address across spaces', () => {
  function seed(slug: string, space: string | null): string {
    const id = newRecordId()
    db()
      .query(
        `INSERT INTO doc (scope,subject,slug,title,body,delivery,audiences,created_at,updated_at,record_id,space_id)
         VALUES ('global',NULL,?,?,?,'demand','["technical"]','a','a',?,?)`,
      )
      .run(slug, `T-${space}`, `B-${space}`, id, space)
    return id
  }

  function rememberPersonal(): void {
    db()
      .query("INSERT INTO schema_meta(key,value) VALUES ('record_personal_space','space-personal')")
      .run()
  }

  test('rows in two non-owner spaces refuse by name and point at the report', () => {
    rememberPersonal()
    seed('both', 'space-x')
    seed('both', 'space-y')
    expect(() => getDocStore('global', null, 'both')).toThrow(
      /global\/_\/both exists in several spaces \(space-x, space-y\).*record doc-owners/,
    )
    seed('both', 'space-personal')
    expect(getDocStore('global', null, 'both')?.title).toBe('T-space-personal')
  })

  test('a legacy project-less row in a non-personal space is read when it is the only row', () => {
    rememberPersonal()
    seed('legacy-only', 'space-alpha')
    expect(getDocStore('global', null, 'legacy-only')?.body).toBe('B-space-alpha')
  })

  test('an address cached in two spaces is one subject match', () => {
    rememberPersonal()
    seed('twice', 'space-personal')
    seed('twice', 'space-x')
    expect(getDocStore('global', undefined, 'twice')?.title).toBe('T-space-personal')
  })
})
