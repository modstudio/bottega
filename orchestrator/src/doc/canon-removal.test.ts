import { describe, expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import { setDoc } from '../../test/fixtures/docs.ts'
import { db } from '../database/db.ts'
import { upsertProject } from '../project/projects.ts'
import {
  productionStepCatalogue,
  promoteStepCatalogueLocal,
  setStepCatalogueLocal,
} from '../workflow/step-catalogue.ts'
import { readDocForWrite } from './doc-authoritative-read.ts'
import { removeReadDoc } from './doc-removal-service.ts'
import type { DocRemovalContext } from './doc-remove.ts'

const targetSlug = 'removal-target.md'
const targetBody = '---\ndescription: Removal target\n---\n\n# Target\n'
const citation = `Read [the target](${targetSlug}).\n`

async function removeTarget(
  scope: string,
  subject: string | null,
  slug: string,
  context: DocRemovalContext,
  owner: string | null = null,
) {
  return removeReadDoc(await readDocForWrite(scope, subject, slug, owner), context)
}

describe('stored canon removal preflight', () => {
  test('removeReadDoc supplies shared workflow step bodies to the decision', async () => {
    const target = await setDoc({
      scope: 'canon',
      subject: null,
      slug: targetSlug,
      title: 'Target',
      body: targetBody,
      allowCanonBootstrap: true,
    })
    const current = productionStepCatalogue().definition
    const draft = setStepCatalogueLocal(
      {
        steps: [
          ...current.steps,
          {
            slug: 'canon-removal-citer',
            lifecycle: 'implement',
            title: 'Canon removal citer',
            body: citation,
            floor: ['ruling'],
            jobs: [],
            actions: [],
            stage: 'review',
            autonomy: 'ask',
            needs: [],
          },
        ],
      },
      'test workflow citation',
      'test',
    )
    promoteStepCatalogueLocal(draft.n, 'publish test workflow citation', 'test')

    await expect(
      removeTarget('canon', null, targetSlug, {
        reason: 'test removal',
        expectedRevision: target.revision!,
      }),
    ).rejects.toThrow('workflow step canon-removal-citer:1')
  })

  test("refuses removing a user row cited by another of the owner's rows", async () => {
    const owner = '01990000-0000-7000-8000-000000000954'
    const target = await setDoc({
      scope: 'canon',
      subject: null,
      owner,
      slug: targetSlug,
      title: 'Target',
      body: targetBody,
      allowCanonBootstrap: true,
    })
    await setDoc({
      scope: 'canon',
      subject: null,
      owner,
      slug: 'AGENTS.md',
      title: 'Reference',
      body: citation,
      allowCanonBootstrap: true,
    })

    await expect(
      removeTarget(
        'canon',
        null,
        targetSlug,
        { reason: 'test owned removal', expectedRevision: target.revision! },
        owner,
      ),
    ).rejects.toThrow('AGENTS.md:1')
  })

  test("checks an unmanaged project's canon before removing a global row", async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'unmanaged',
      path: process.cwd(),
      canon: true,
      settings: { managedContext: false },
    })
    const project = db()
      .query<{ record_id: string }, []>("SELECT record_id FROM project WHERE name='unmanaged'")
      .get()!
    const targetRecordId = newRecordId()
    const targetRevisionId = newRecordId()
    db()
      .query(
        `INSERT INTO doc
         (record_id,scope,subject,slug,title,project_record_id,body,delivery,created_at,updated_at,
          audiences,source_files)
         VALUES (?,'canon',NULL,?,'Target',NULL,?,'inject','2026-10-20','2026-10-20','["internal"]','[]'),
                (?,'canon','unmanaged','AGENTS.md','Citer',?,?,'inject','2026-10-20','2026-10-20','["internal"]','[]')`,
      )
      .run(targetRecordId, targetSlug, targetBody, newRecordId(), project.record_id, citation)
    db()
      .query(
        `INSERT INTO doc_revision
         (record_id,number,doc_record_id,scope,slug,op,title,body,delivery,author,reason,at,audiences)
         VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM doc_revision),?,'canon',?,'create','Target',?,
           'inject','test','seed removal fixture','2026-10-20','["internal"]')`,
      )
      .run(targetRevisionId, targetRecordId, targetSlug, targetBody)

    await expect(
      removeTarget('canon', null, targetSlug, {
        reason: 'test global removal',
        expectedRevision: targetRevisionId,
        collectCanonLintInput: () => ({
          files: [],
          codexProjectDoc: true,
          trackedPaths: [],
          packageScripts: [],
          sourceTexts: [],
        }),
      }),
    ).rejects.toThrow('AGENTS.md:1')
    expect(db().query('SELECT COUNT(*) AS n FROM doc WHERE slug=?').get(targetSlug)).toEqual({
      n: 1,
    })
  })
})
