import { afterEach, describe, expect, test } from 'bun:test'
import type { SecurityRunner } from '../../../shared/keychain.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { forgetRecordSessionToken } from '../../../shared/record-session.ts'
import { listDocRevisions } from '../../test/fixtures/doc-local-read.ts'
import { db } from '../database/db.ts'
import { RECORD_SESSION_KEY } from '../record/record-auth.ts'
import { rememberSignedInRecordUser } from '../record/record-session.ts'
import {
  currentDocRevision,
  decideDocRevisionAuthor,
  listStoredDocRevisions,
} from './doc-revision-store.ts'
import { setDoc } from './docs.ts'

const SECURITY_RUNNER_KEY = Symbol.for('orch.security-runner')
const securityHolder = globalThis as typeof globalThis & {
  [SECURITY_RUNNER_KEY]?: SecurityRunner
}

afterEach(() => {
  delete securityHolder[SECURITY_RUNNER_KEY]
  forgetRecordSessionToken()
})

describe('document revision author', () => {
  test('uses the session when nobody is signed in', () => {
    expect(decideDocRevisionAuthor({ signedInUserId: null, session: 'session-1' })).toBe(
      'session-1',
    )
  })

  test('uses unknown when nobody is signed in and there is no session', () => {
    expect(decideDocRevisionAuthor({ signedInUserId: null, session: null })).toBe('unknown')
  })

  test('the real write path stores the signed-in user and session while preserving an explicit author', async () => {
    let keychainToken: string | null = 'fixture-record-token'
    securityHolder[SECURITY_RUNNER_KEY] = (argv, stdin) => {
      if (argv[1] === 'find-generic-password') {
        return keychainToken
          ? {
              exitCode: 0,
              stdout: new TextEncoder().encode(`${keychainToken}\n`),
              stderr: new Uint8Array(),
            }
          : { exitCode: 44, stdout: new Uint8Array(), stderr: new Uint8Array() }
      }
      keychainToken = new TextDecoder().decode(stdin).trim().split('\n')[0] ?? null
      return { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() }
    }
    db()
      .query('INSERT INTO schema_meta(key,value) VALUES (?,?)')
      .run(RECORD_SESSION_KEY, 'fixture-record-token')
    rememberSignedInRecordUser({
      id: 'user-1',
      name: 'Ada Lovelace',
      email: 'ada@example.test',
    })
    process.env.CLAUDE_CODE_SESSION_ID = 'harness-session'

    const created = await setDoc({
      scope: 'global',
      subject: null,
      slug: 'revision-author',
      title: 'Revision author',
      body: 'First.',
      delivery: 'demand',
      reason: 'created',
    })
    await setDoc({
      scope: 'global',
      subject: null,
      slug: created.slug,
      title: created.title,
      body: 'Second.',
      delivery: created.delivery,
      reason: 'updated',
      author: 'Release operator',
      expectedRevision: created.revision!,
    })

    expect(listDocRevisions('global', null, created.slug).map(({ author }) => author)).toEqual([
      'Release operator',
      'user-1',
    ])
    expect(
      db()
        .query<{ author: string; session_id: string | null }, [string]>(
          'SELECT author, session_id FROM doc_revision WHERE slug=? ORDER BY number',
        )
        .all(created.slug),
    ).toEqual([
      { author: 'user-1', session_id: 'harness-session' },
      { author: 'Release operator', session_id: 'harness-session' },
    ])
  })
})

describe('document revisions by address across spaces', () => {
  test('a revision read resolves through the doc row', () => {
    db()
      .query("INSERT INTO schema_meta(key,value) VALUES ('record_personal_space','space-personal')")
      .run()
    const doc = (space: string): string => {
      const id = newRecordId()
      db()
        .query(
          `INSERT INTO doc (scope,subject,slug,title,body,delivery,audiences,created_at,updated_at,record_id,space_id)
           VALUES ('global',NULL,'rev','T','B','demand','["technical"]','a','a',?,?)`,
        )
        .run(id, space)
      return id
    }
    const revision = (docId: string, number: number): string => {
      const id = newRecordId()
      db()
        .query(
          `INSERT INTO doc_revision (record_id,number,doc_record_id,scope,subject,slug,op,title,body,delivery,audiences,position,featured,status,kind,related_subject_ids,source_files,author,reason,at)
           VALUES (?,?,?,'global',NULL,'rev','set','T','B','demand','["technical"]',0,0,'current','working','[]','[]','a','r','a')`,
        )
        .run(id, number, docId)
      return id
    }
    const owned = revision(doc('space-personal'), 9001)
    revision(doc('space-x'), 9002)
    expect(currentDocRevision('global', null, 'rev')).toBe(owned)
    expect(listStoredDocRevisions('global', null, 'rev').map((row) => row.number)).toEqual([9001])
  })
})
