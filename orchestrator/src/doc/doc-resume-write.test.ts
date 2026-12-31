import { describe, expect, test } from 'bun:test'
import { SQL } from 'bun'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { getDoc, listDocRevisions } from '../../test/fixtures/doc-local-read.ts'
import { consumeDoc, setDoc } from '../../test/fixtures/docs.ts'
import { db } from '../database/db.ts'
import { upsertProject } from '../project/projects.ts'
import {
  getRecordDoc,
  listRecordDocRevisions,
  restoreRecordDoc,
  upsertRecordDoc,
} from '../record/record-docs.ts'
import { resumeFrontmatter } from './doc-resume-frontmatter.ts'
import { openResumeViolations, resumeWriteRefusal } from './doc-resume-write.ts'
import { restoreDoc } from './docs.ts'

const written = '2026-10-20T12:34:56.000Z'
const actorUrl = process.env.BOTTEGA_RECORD_URL
const adminUrl = process.env.BOTTEGA_TEST_POSTGRES_URL
const hosted = actorUrl && adminUrl ? describe : describe.skip

function brief(lines: string[] = [], status = 'open'): string {
  return `---\nstatus: ${status}\nepic: DEV-1439\nproject: ${PLATFORM_SLUG}\nwritten: ${written}\n---\n\n${lines.join('\n')}\n`
}

function violations(body: string) {
  return openResumeViolations(body, resumeFrontmatter(body)!.top)
}

describe('open resume write decision', () => {
  for (const field of ['project', 'written'] as const) {
    test(`reports a missing ${field} alone`, () => {
      const body = brief(['NEXT ACTION: continue']).replace(
        `${field}: ${field === 'project' ? PLATFORM_SLUG : written}\n`,
        '',
      )
      expect(violations(body)).toEqual([
        {
          offendingText: `${field}: <missing or empty>`,
          remedy: `supply a non-empty top-level ${field} field`,
        },
      ])
    })

    test(`reports an empty ${field} alone`, () => {
      const value = field === 'project' ? PLATFORM_SLUG : written
      const body = brief(['NEXT ACTION: continue']).replace(`${field}: ${value}`, `${field}:   `)
      expect(violations(body)).toEqual([
        {
          offendingText: `${field}: <missing or empty>`,
          remedy: `supply a non-empty top-level ${field} field`,
        },
      ])
    })
  }

  test('accepts an epic tracker key alone', () => {
    expect(violations(brief(['NEXT ACTION: continue']))).toEqual([])
  })

  test('accepts a task tracker key alone', () => {
    const body = brief(['NEXT ACTION: continue']).replace('epic: DEV-1439', 'task: STO-1080')
    expect(violations(body)).toEqual([])
  })

  test('accepts both epic and task tracker keys', () => {
    const body = brief(['NEXT ACTION: continue']).replace(
      'epic: DEV-1439',
      'epic: DEV-1439\ntask: STO-1080',
    )
    expect(violations(body)).toEqual([])
  })

  test('reports neither epic nor task', () => {
    const body = brief(['NEXT ACTION: continue']).replace('epic: DEV-1439\n', '')
    expect(violations(body)).toEqual([
      {
        offendingText: 'epic or task: <missing>',
        remedy: 'supply a top-level epic or task field holding a tracker key',
      },
    ])
  })

  test('reports a present tracker field whose value is not a key', () => {
    const body = brief(['NEXT ACTION: continue']).replace('DEV-1439', 'sync-redesign')
    expect(violations(body)).toEqual([
      {
        offendingText: 'epic: sync-redesign',
        remedy: 'supply epic as a tracker key such as DEV-1208',
      },
    ])
  })

  test('reports an invalid written timestamp alone', () => {
    const body = brief(['NEXT ACTION: continue']).replace(written, 'Tuesday afternoon')
    expect(violations(body)).toEqual([
      {
        offendingText: 'written: Tuesday afternoon',
        remedy: 'supply written as an ISO 8601 timestamp with a timezone',
      },
    ])
  })

  test('reports a missing NEXT ACTION line alone', () => {
    expect(violations(brief(['Continue the work.']))).toEqual([
      {
        offendingText: 'NEXT ACTION: <missing>',
        remedy: 'add an explicit NEXT ACTION line',
      },
    ])
  })

  test('does not find NEXT ACTION in frontmatter', () => {
    const body = brief(['Continue the work.']).replace(
      'project:',
      'next_action: NEXT ACTION: hidden\nproject:',
    )
    expect(violations(body).map(({ offendingText }) => offendingText)).toContain(
      'NEXT ACTION: <missing>',
    )
  })

  test('does not accept prose beginning with NEXT ACTION', () => {
    expect(violations(brief(['NEXT ACTION was discussed.']))).toEqual([
      {
        offendingText: 'NEXT ACTION: <missing>',
        remedy: 'add an explicit NEXT ACTION line',
      },
    ])
  })

  test('accepts a NEXT ACTION label with non-empty text', () => {
    expect(violations(brief(['- **NEXT ACTION**: continue']))).toEqual([])
  })

  test('accepts a NEXT ACTION heading followed by non-empty content', () => {
    expect(violations(brief(['### NEXT ACTION', '', 'Continue the work.']))).toEqual([])
  })

  for (const location of [
    '/tmp/session/notes.md',
    '/private/tmp/session/notes.md',
    '/var/folders/aa/session/notes.md',
    'notes/scratchpad/handoff.md',
    '/state/orchestrator/runs/123/output.md',
  ]) {
    test(`reports scratch location ${location} alone with its offending text`, () => {
      expect(violations(brief(['NEXT ACTION: continue', location]))).toEqual([
        {
          offendingText: location,
          remedy: 'remove the scratch location and name a durable repository or doc-store location',
        },
      ])
    })
  }

  test('accepts the word scratchpad in prose, which names no location', () => {
    expect(
      violations(
        brief([
          'NEXT ACTION: continue',
          'The session scratchpad holds nothing the next session needs',
        ]),
      ),
    ).toEqual([])
  })

  test('accepts URLs whose paths name scratch and run-artifact locations', () => {
    expect(
      violations(
        brief([
          'NEXT ACTION: continue',
          'https://example.test/docs/scratchpad/handoff',
          'custom+https://example.test/state/orchestrator/runs/123/reply.json',
        ]),
      ),
    ).toEqual([])
  })

  test('accepts remote commands that name remote /tmp paths', () => {
    for (const command of [
      'ssh host cat /tmp/out',
      'sftp host:/tmp/out',
      'scp /tmp/out host:x',
      'rsync host:/tmp/out .',
      'fly ssh console --command cat /tmp/out',
    ]) {
      expect(violations(brief(['NEXT ACTION: continue', command]))).toEqual([])
    }
    expect(violations(brief(['NEXT ACTION: continue', 'cat /tmp/out']))).toHaveLength(1)
  })

  test('does not exempt scratch paths in prose that merely mentions a remote command', () => {
    for (const line of [
      'The fly project stores /tmp/out locally',
      'Use /tmp/out after discussing ssh access',
      'The ssh plan leaves /tmp/out on this machine',
    ]) {
      expect(violations(brief(['NEXT ACTION: continue', line]))).toHaveLength(1)
    }
  })

  test('returns all violations together', () => {
    const body = `---\nstatus: open\nepic:\nproject:\nwritten:\n---\n\n/tmp/a /private/tmp/b /var/folders/c notes/scratchpad/d /state/orchestrator/runs/e\n`
    expect(violations(body).map(({ offendingText }) => offendingText)).toEqual([
      'epic: ',
      'project: <missing or empty>',
      'written: <missing or empty>',
      'NEXT ACTION: <missing>',
      '/tmp/a',
      '/private/tmp/b',
      '/var/folders/c',
      'notes/scratchpad/d',
      '/state/orchestrator/runs/e',
    ])
  })

  test('accepts a clean open brief and every supported NEXT ACTION line form', () => {
    for (const line of [
      'NEXT ACTION: continue',
      '**next action**: continue',
      '- NEXT ACTION: continue',
      '1. _NEXT ACTION_: continue',
      '### NEXT ACTION\n\ncontinue',
    ]) {
      const body = brief([line])
      expect(resumeWriteRefusal('clean', body, resumeFrontmatter(body))).toBeNull()
    }
  })

  test('accepts a consumed brief with every open-brief violation', () => {
    const body = '---\nstatus: consumed\n---\n\n/tmp/non-compliant\n'
    expect(resumeWriteRefusal('old', body, resumeFrontmatter(body))).toBeNull()
  })
})

describe('resume write adapters', () => {
  test('setDoc refuses to consume an open brief and leaves it open', async () => {
    upsertProject({ recordId: newRecordId(), name: 'resume-set-consume', path: '/w/set-consume' })
    const stored = await setDoc({
      scope: 'resume',
      subject: 'resume-set-consume',
      slug: 'handoff',
      title: 'Handoff',
      body: brief(['NEXT ACTION: continue']),
    })

    await expect(
      setDoc({
        scope: stored.scope,
        subject: stored.subject,
        slug: stored.slug,
        title: stored.title,
        body: stored.body.replace('status: open', 'status: consumed'),
        expectedRevision: stored.revision ?? undefined,
      }),
    ).rejects.toThrow(
      `consume_doc or ${PLATFORM_SLUG} doc consume handoff --scope resume --subject resume-set-consume`,
    )
    expect(
      resumeFrontmatter(getDoc(stored.scope, stored.subject, stored.slug)!.body)?.status?.value,
    ).toBe('open')

    await expect(
      setDoc({
        scope: 'resume',
        subject: 'resume-set-consume',
        slug: 'new-consumed',
        title: 'New consumed',
        body: brief(['NEXT ACTION: continue'], 'consumed'),
      }),
    ).rejects.toThrow('set_doc cannot change status to consumed')
  })

  test('setDoc still writes open briefs and rewrites already-consumed briefs', async () => {
    upsertProject({ recordId: newRecordId(), name: 'resume-set-allowed', path: '/w/set-allowed' })
    const open = await setDoc({
      scope: 'resume',
      subject: 'resume-set-allowed',
      slug: 'allowed',
      title: 'Allowed',
      body: brief(['NEXT ACTION: continue']),
    })
    const consumed = await consumeDoc(open.scope, open.subject, open.slug)

    const rewritten = await setDoc({
      scope: consumed.scope,
      subject: consumed.subject,
      slug: consumed.slug,
      title: consumed.title,
      body: `${consumed.body}\nRewritten after consumption.\n`,
      expectedRevision: consumed.revision ?? undefined,
    })
    expect(rewritten.body).toContain('Rewritten after consumption.')
  })

  test('setDoc refuses an open brief with a scratch path and lists the remedy', async () => {
    upsertProject({ recordId: newRecordId(), name: 'resume-write', path: '/w/resume-write' })
    await expect(
      setDoc({
        scope: 'resume',
        subject: 'resume-write',
        slug: 'scratch-path',
        title: 'Scratch path',
        body: brief(['NEXT ACTION: continue', '/tmp/session/notes.md']),
      }),
    ).rejects.toThrow(
      '"/tmp/session/notes.md"; cleared by: remove the scratch location and name a durable repository or doc-store location',
    )
  })

  test('consuming a stored non-compliant open brief succeeds', async () => {
    upsertProject({ recordId: newRecordId(), name: 'resume-consume', path: '/w/resume-consume' })
    const stored = await setDoc({
      scope: 'resume',
      subject: 'resume-consume',
      slug: 'old-shape',
      title: 'Old shape',
      body: brief(['NEXT ACTION: continue']),
    })
    db()
      .query('UPDATE doc SET body=? WHERE record_id=?')
      .run('---\nstatus: open\n---\n\n/tmp/legacy\n', stored.record_id)
    const consumed = await consumeDoc('resume', 'resume-consume', stored.slug)
    expect(consumed.body).toContain('status: consumed')
    expect(consumed.body).toContain('/tmp/legacy')
  })

  test('restoring a non-compliant open revision refuses without hiding the revision', async () => {
    upsertProject({ recordId: newRecordId(), name: 'resume-restore-rule', path: '/w/restore' })
    const stored = await setDoc({
      scope: 'resume',
      subject: 'resume-restore-rule',
      slug: 'old-revision',
      title: 'Old revision',
      body: brief(['NEXT ACTION: continue']),
    })
    const revision = listDocRevisions('resume', 'resume-restore-rule', stored.slug)[0]!
    db()
      .query('UPDATE doc_revision SET body=? WHERE record_id=?')
      .run('---\nstatus: open\n---\n\n/tmp/legacy\n', revision.record_id)
    await expect(
      restoreDoc('resume', 'resume-restore-rule', stored.slug, revision.record_id, {
        reason: 'restore old revision',
      }),
    ).rejects.toThrow(
      `The revision remains readable; cleared by: read the revision, correct its body, then write it with ${PLATFORM_SLUG} doc set.`,
    )
    expect(getDoc('resume', 'resume-restore-rule', stored.slug)?.body).toBe(
      brief(['NEXT ACTION: continue']),
    )
  })

  test('hosted upsert refuses before connecting when an open brief violates the shape', async () => {
    await expect(
      upsertRecordDoc({
        url: 'postgres://record.invalid/record',
        userId: newRecordId(),
        spaceId: newRecordId(),
        scope: 'resume',
        subject: PLATFORM_SLUG,
        slug: 'hosted-scratch',
        title: 'Hosted scratch',
        body: brief(['NEXT ACTION: continue', '/orchestrator/runs/123/reply.json']),
        reason: 'test hosted refusal',
        author: 'tester',
      }),
    ).rejects.toThrow('/orchestrator/runs/123/reply.json')
  })
})

hosted('hosted resume restore', () => {
  const spaceId = '01990000-0000-7000-8000-000000001439'
  const userId = '01990000-0000-7000-8000-000000001440'
  const membershipId = '01990000-0000-7000-8000-000000001441'
  const projectId = '01990000-0000-7000-8000-000000001442'

  test('refuses a non-compliant open revision without changing or hiding it', async () => {
    const admin = new SQL(adminUrl!)
    const tenant = { url: actorUrl!, spaceId, userId }
    const currentBody = brief(['NEXT ACTION: keep the live body'])
    const historicalBody = '---\nstatus: open\n---\n\n/tmp/legacy\n'
    try {
      await admin`
        INSERT INTO space (id,name,slug,created_at)
        VALUES (${spaceId}::uuid,'resume restore','resume-restore',now())
      `
      await admin`
        INSERT INTO "user" (id,email,name,created_at)
        VALUES (${userId}::uuid,'resume-restore@example.test','Resume Restore',now())
      `
      await admin`
        INSERT INTO membership (id,space_id,user_id,role,permission,created_at)
        VALUES (${membershipId}::uuid,${spaceId}::uuid,${userId}::uuid,'member','write',now())
      `
      await admin`
        INSERT INTO project (id,space_id,name,created_at)
        VALUES (${projectId}::uuid,${spaceId}::uuid,${PLATFORM_SLUG},now())
      `
      const created = await upsertRecordDoc({
        ...tenant,
        scope: 'resume',
        subject: PLATFORM_SLUG,
        projectId,
        slug: 'hosted-restore-rule',
        title: 'Hosted restore rule',
        body: brief(['NEXT ACTION: create the newer revision']),
        delivery: 'demand',
        reason: 'create hosted resume',
        author: userId,
      })
      const current = await upsertRecordDoc({
        ...tenant,
        scope: 'resume',
        subject: PLATFORM_SLUG,
        projectId,
        slug: 'hosted-restore-rule',
        title: 'Hosted restore rule',
        body: currentBody,
        delivery: 'demand',
        reason: 'write current hosted resume',
        author: userId,
        expectedRevision: created.revisionId,
      })
      await admin`UPDATE doc_revision SET body=${historicalBody} WHERE id=${created.revisionId}::uuid`

      await expect(
        restoreRecordDoc({
          ...tenant,
          id: created.id,
          revisionId: created.revisionId,
          reason: 'restore old hosted resume',
          author: userId,
          expectedRevision: current.revisionId,
        }),
      ).rejects.toThrow(
        `The revision remains readable; cleared by: read the revision, correct its body, then write it with ${PLATFORM_SLUG} doc set.`,
      )
      expect((await getRecordDoc({ ...tenant, id: created.id }))?.body).toBe(currentBody)
      expect(
        (await listRecordDocRevisions({ ...tenant, id: created.id }))?.find(
          ({ id }) => id === created.revisionId,
        )?.body,
      ).toBe(historicalBody)
    } finally {
      await admin`UPDATE doc SET latest_revision_id=NULL WHERE space_id=${spaceId}::uuid`
      await admin`DELETE FROM doc_revision WHERE space_id=${spaceId}::uuid`
      await admin`DELETE FROM doc WHERE space_id=${spaceId}::uuid`
      await admin`DELETE FROM project WHERE space_id=${spaceId}::uuid`
      await admin`DELETE FROM membership WHERE space_id=${spaceId}::uuid`
      await admin`DELETE FROM "user" WHERE id=${userId}::uuid`
      await admin`DELETE FROM space WHERE id=${spaceId}::uuid`
      await admin.close()
    }
  })
})
