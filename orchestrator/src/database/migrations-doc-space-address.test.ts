import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import { applyMigrations } from './migrations.ts'
import { migrationBoundaryTestDatabase } from './test-database.fixture.ts'

const BOUNDARY = '0254_doc_space_address'

// Keep the boundary replay out of an individual test's timed body.
migrationBoundaryTestDatabase(BOUNDARY).close()

const SPACE_A = '11111111-1111-4111-8111-111111111111'
const SPACE_B = '22222222-2222-4222-8222-222222222222'

function insertDoc(database: Database, id: string, slug: string, spaceId: string | null): void {
  database
    .query(`INSERT INTO doc(record_id,scope,subject,slug,title,body,delivery,created_at,updated_at,audiences,space_id,summary,checked_against_commit,source_files,position,featured)
      VALUES (?,'global',NULL,?,'T','Body '||?,'demand','a','b','["technical"]',?,'sum-'||?,'sha-'||?,'["f-'||?||'"]',7,1)`)
    .run(id, slug, slug, spaceId, slug, slug, slug)
}

test('doc rebuild keeps every row, revision and related-subject link, and scopes the address to a space', () => {
  const database = migrationBoundaryTestDatabase(BOUNDARY)
  try {
    const project = newRecordId()
    const subject = newRecordId()
    database
      .query(
        "INSERT INTO project(record_id,name,path,canon,settings) VALUES (?,'fixture','/fixture',1,'{}')",
      )
      .run(project)
    database
      .query(
        "INSERT INTO subject(id,project_record_id,name,definition,position,created_at,updated_at) VALUES (?,?,'Docs','Docs.',0,'a','a')",
      )
      .run(subject, project)
    const rows = [
      { id: newRecordId(), slug: 'local', space: null },
      { id: newRecordId(), slug: 'hosted-a', space: SPACE_A },
      { id: newRecordId(), slug: 'hosted-b', space: SPACE_B },
    ]
    for (const row of rows) insertDoc(database, row.id, row.slug, row.space)
    database
      .query(
        `INSERT INTO doc(record_id,scope,subject,slug,title,body,delivery,created_at,updated_at,audiences,parent_record_id,position)
         VALUES (?,'global',NULL,'child','C','c','demand','a','b','["technical"]',?,3)`,
      )
      .run(newRecordId(), rows[0]!.id)
    const revisions = rows.map((row, index) => {
      const id = newRecordId()
      database
        .query(`INSERT INTO doc_revision(record_id,number,doc_record_id,scope,subject,slug,op,title,body,delivery,author,reason,at,audiences,summary,checked_against_commit,source_files,related_subject_ids,position,featured)
          VALUES (?,?,?,'global',NULL,?,'create','T','b','demand','tester','seed','a','["technical"]','rsum-'||?,'rsha-'||?,'["rf-'||?||'"]','["rel-'||?||'"]',5,1)`)
        .run(id, index + 1, row.id, row.slug, row.slug, row.slug, row.slug, row.slug)
      return id
    })
    const related = newRecordId()
    database
      .query('INSERT INTO doc_related_subject(record_id,doc_record_id,subject_id) VALUES (?,?,?)')
      .run(related, rows[1]!.id, subject)
    const everyRow = () =>
      JSON.stringify(
        ['doc', 'doc_revision', 'doc_related_subject'].map((table) =>
          database.query(`SELECT * FROM ${table} ORDER BY record_id`).all(),
        ),
      )
    const before = everyRow()

    expect(applyMigrations(database)).toContain(BOUNDARY)

    expect(everyRow()).toBe(before)
    const count = (table: string) =>
      database.query<{ n: number }, []>(`SELECT COUNT(*) n FROM ${table}`).get()!.n
    expect([count('doc'), count('doc_revision'), count('doc_related_subject')]).toEqual([4, 3, 1])
    expect(
      database
        .query<{ doc_record_id: string }, []>(
          'SELECT doc_record_id FROM doc_revision ORDER BY number',
        )
        .all()
        .map((row) => row.doc_record_id),
    ).toEqual(rows.map((row) => row.id))
    expect(revisions).toHaveLength(3)
    expect(
      database
        .query<{ doc_record_id: string }, []>('SELECT doc_record_id FROM doc_related_subject')
        .get()!.doc_record_id,
    ).toBe(rows[1]!.id)
    expect(
      database
        .query<{ name: string; unique: number; partial: number }, []>(
          "SELECT name, \"unique\", partial FROM pragma_index_list('doc') WHERE name IN ('doc_address','doc_hosted_address','doc_local_address') ORDER BY name",
        )
        .all(),
    ).toEqual([
      { name: 'doc_hosted_address', unique: 1, partial: 1 },
      { name: 'doc_local_address', unique: 1, partial: 1 },
    ])

    // The same address now coexists in two spaces, and stays unique inside one.
    insertDoc(database, newRecordId(), 'hosted-a', SPACE_B)
    expect(() => insertDoc(database, newRecordId(), 'hosted-a', SPACE_A)).toThrow()
    expect(() => insertDoc(database, newRecordId(), 'local', null)).toThrow()
    insertDoc(database, newRecordId(), 'local', SPACE_A)
  } finally {
    database.close()
  }
})
