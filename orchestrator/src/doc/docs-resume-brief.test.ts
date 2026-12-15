import { describe, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { getDoc, listDocRevisions } from '../../test/fixtures/doc-local-read.ts'
import { consumeDoc, removeDoc, setDoc } from '../../test/fixtures/docs.ts'
import { db } from '../database/db.ts'
import { upsertProject } from '../project/projects.ts'
import { parseResumeFrontmatter, resumeAge } from './doc-resume-frontmatter.ts'
import { readOpenResumeAtAddress, readOpenResumes } from './doc-resume-list.ts'
import { restoreDoc } from './docs.ts'

const repositoryRoot = fileURLToPath(new URL('../../..', import.meta.url)).replace(/\/$/, '')
const knownRepository = repositoryRoot
const otherRepository = `${repositoryRoot}/hub`

describe('scoped operator docs', () => {
  test('restoring a resume document writes its registered project id', async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'resume-restore',
      path: process.cwd(),
      stack: null,
      canon: true,
      settings: {},
    })
    const project = db()
      .query('SELECT record_id FROM project WHERE name=?')
      .get('resume-restore') as {
      record_id: string
    }
    const created = await setDoc({
      scope: 'resume',
      subject: 'resume-restore',
      slug: 'restore-project-id',
      title: 'Resume',
      body: '---\nstatus: open\nepic: DEV-1439\nproject: resume-restore\nwritten: 2026-10-20T12:00:00.000Z\n---\n\nOriginal.\n\nNEXT ACTION: continue\n',
    })
    const createRevision = listDocRevisions('resume', 'resume-restore', 'restore-project-id')[0]!
    db().query('UPDATE doc SET project_record_id=NULL WHERE record_id=?').run(created.record_id)

    await restoreDoc('resume', 'resume-restore', created.slug, createRevision.record_id, {
      reason: 'restore over existing resume',
    })
    expect(getDoc('resume', 'resume-restore', created.slug)?.project_record_id).toBe(
      project.record_id,
    )

    await removeDoc('resume', 'resume-restore', created.slug)
    const restored = await restoreDoc(
      'resume',
      'resume-restore',
      created.slug,
      createRevision.record_id,
      {
        reason: 'restore removed resume',
      },
    )
    expect(restored.project_record_id).toBe(project.record_id)
  })

  test('consumeDoc consults and patches a top-level open status after nested consumed status', async () => {
    const body = '---\nmetadata:\n  status: consumed\nstatus: open\n---\n\nBODY\n'
    await setDoc({ scope: 'global', subject: null, slug: 'top-open', title: 'Top open', body })

    const result = await consumeDoc('global', null, 'top-open')

    expect(result.already_consumed).toBe(false)
    expect(result.body).toContain('metadata:\n  status: consumed\nstatus: consumed\n')
    expect(parseResumeFrontmatter(result.body)?.status).toBe('consumed')
  })

  test('consumeDoc patches the top-level status and leaves an earlier nested open status unchanged', async () => {
    const body = '---\nmetadata:\n  status: open\nstatus: open\n---\n\nBODY\n'
    await setDoc({ scope: 'global', subject: null, slug: 'both-open', title: 'Both open', body })

    const result = await consumeDoc('global', null, 'both-open')

    expect(result.already_consumed).toBe(false)
    expect(result.body).toContain('metadata:\n  status: open\nstatus: consumed\n')
    expect(parseResumeFrontmatter(result.body)?.status).toBe('consumed')
  })

  test('consumeDoc rejects documents without frontmatter or a status field', async () => {
    await setDoc({ scope: 'global', subject: null, slug: 'plain', title: 'Plain', body: 'BODY\n' })
    await setDoc({
      scope: 'global',
      subject: null,
      slug: 'statusless',
      title: 'Missing Status',
      body: '---\nepic: demo\n---\nBODY\n',
    })
    await expect(consumeDoc('global', null, 'plain')).rejects.toThrow('has no YAML frontmatter')
    await expect(consumeDoc('global', null, 'statusless')).rejects.toThrow('has no status field')
  })

  const resumeBody = (status: string, written = '2026-09-03T00:00:00.000Z') => {
    return `---\nstatus: ${status}\nepic: DEV-1439\nproject: known\nwritten: ${written}\n---\n\nNEXT ACTION: continue\n`
  }

  test('resumeAge uses a single largest unit', () => {
    const now = Date.parse('2026-09-03T12:00:00.000Z')
    expect(resumeAge(now, now)).toBe('0s')
    expect(resumeAge(now - 20_000, now)).toBe('20s')
    expect(resumeAge(now - 20 * 60_000, now)).toBe('20m')
    expect(resumeAge(now - 3 * 3600_000, now)).toBe('3h')
    expect(resumeAge(now - 3 * 86_400_000, now)).toBe('3d')
    expect(resumeAge(now - 59_000, now)).toBe('59s')
    expect(resumeAge(now - 60_000, now)).toBe('1m')
    expect(resumeAge(now - 3600_000, now)).toBe('1h')
    expect(resumeAge(now - 86_400_000, now)).toBe('1d')
  })

  test('readOpenResumes carries the written-without-session mark', async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'known',
      path: knownRepository,
      stack: null,
      canon: true,
      settings: {},
    })
    await setDoc({
      scope: 'resume',
      subject: 'known',
      slug: 'external-brief',
      title: 'External brief',
      body: `${resumeBody('open').replace('written:', 'written_without_session: true\nwritten:')}`,
    })

    expect((await readOpenResumes(knownRepository)).open).toContainEqual(
      expect.objectContaining({ slug: 'external-brief', writtenWithoutSession: true }),
    )
  })

  test('open resume address lookup distinguishes absent, unmarked, and externally marked briefs', async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'known',
      path: knownRepository,
      stack: null,
      canon: true,
      settings: {},
    })
    expect(await readOpenResumeAtAddress('known', 'lookup-absent')).toBeNull()
    await setDoc({
      scope: 'resume',
      subject: 'known',
      slug: 'lookup-unmarked',
      title: 'Unmarked brief',
      body: resumeBody('open'),
    })
    await setDoc({
      scope: 'resume',
      subject: 'known',
      slug: 'lookup-marked',
      title: 'Marked brief',
      body: resumeBody('open').replace('written:', 'written_without_session: true\nwritten:'),
    })

    expect(await readOpenResumeAtAddress('known', 'lookup-unmarked')).toEqual({
      writtenWithoutSession: false,
    })
    expect(await readOpenResumeAtAddress('known', 'lookup-marked')).toEqual({
      writtenWithoutSession: true,
    })
  })

  test('parseResumeFrontmatter returns null only without a block and skips unreadable lines', () => {
    expect(parseResumeFrontmatter('no fence')).toBeNull()
    expect(parseResumeFrontmatter('---\nstatus open\n---\n')).toEqual({})
    expect(parseResumeFrontmatter(resumeBody('open', '2026-09-03T00:00:00.000Z'))).toEqual({
      status: 'open',
      epic: 'DEV-1439',
      project: 'known',
      written: '2026-09-03T00:00:00.000Z',
    })
  })

  test('readOpenResumes lists only open briefs for the cwd project, newest first', async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'known',
      path: knownRepository,
      stack: null,
      canon: true,
      settings: {},
    })
    upsertProject({
      recordId: newRecordId(),
      name: 'other',
      path: otherRepository,
      stack: null,
      canon: true,
      settings: {},
    })
    const now = Date.parse('2026-09-03T12:00:00.000Z')
    await setDoc({
      scope: 'resume',
      subject: 'known',
      slug: 'older',
      title: 'Older epic',
      body: resumeBody('open', '2026-09-01T12:00:00.000Z'),
    })
    await setDoc({
      scope: 'resume',
      subject: 'known',
      slug: 'newer',
      title: 'Newer epic',
      body: resumeBody('open', '2026-09-03T11:40:00.000Z'),
    })
    await setDoc({
      scope: 'resume',
      subject: 'known',
      slug: 'done',
      title: 'Consumed',
      body: resumeBody('open', '2026-09-03T11:50:00.000Z'),
    })
    await consumeDoc('resume', 'known', 'done')
    await setDoc({
      scope: 'resume',
      subject: 'known',
      slug: 'broken',
      title: 'Broken',
      body: resumeBody('open'),
    })
    db()
      .query('UPDATE doc SET body=? WHERE scope=? AND subject=? AND slug=?')
      .run('not frontmatter', 'resume', 'known', 'broken')
    await setDoc({
      scope: 'resume',
      subject: 'other',
      slug: 'elsewhere',
      title: 'Other project',
      body: resumeBody('open', '2026-09-03T11:55:00.000Z'),
    })
    await setDoc({
      scope: 'project',
      subject: 'known',
      slug: 'not-a-resume',
      title: 'Project doc',
      body: resumeBody('open', '2026-09-03T11:59:00.000Z'),
    })
    db()
      .query('UPDATE doc SET updated_at=? WHERE scope=? AND subject=? AND slug=?')
      .run('2026-09-01T12:00:00.000Z', 'resume', 'known', 'older')
    db()
      .query('UPDATE doc SET updated_at=? WHERE scope=? AND subject=? AND slug=?')
      .run('2026-09-03T11:40:00.000Z', 'resume', 'known', 'newer')
    expect(await readOpenResumes('/nowhere', now)).toEqual({ open: [], unreadable: [] })
    expect(await readOpenResumes(`${knownRepository}/src`, now)).toEqual({
      open: [
        {
          slug: 'newer',
          title: 'Newer epic',
          age: '20m',
          at: Date.parse('2026-09-03T11:40:00.000Z'),
        },
        {
          slug: 'older',
          title: 'Older epic',
          age: '2d',
          at: Date.parse('2026-09-01T12:00:00.000Z'),
        },
      ],
      unreadable: [{ slug: 'broken', reason: 'no-frontmatter' }],
    })
  })

  test('readOpenResumes measures an open brief from its store write time', async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'known',
      path: knownRepository,
      stack: null,
      canon: true,
      settings: {},
    })
    await setDoc({
      scope: 'resume',
      subject: 'known',
      slug: 'store-time',
      title: 'Store time',
      body: resumeBody('open', '2026-10-07T03:40:00.000Z'),
    })
    db()
      .query('UPDATE doc SET updated_at=? WHERE scope=? AND subject=? AND slug=?')
      .run('2026-10-07T13:00:40.000Z', 'resume', 'known', 'store-time')
    const now = Date.parse('2026-10-07T13:01:40.000Z')

    expect((await readOpenResumes(knownRepository, now)).open).toEqual([
      {
        slug: 'store-time',
        title: 'Store time',
        age: '1m',
        at: Date.parse('2026-10-07T13:00:40.000Z'),
      },
    ])
  })

  test('readOpenResumes orders briefs by store write time instead of written frontmatter', async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'known',
      path: knownRepository,
      stack: null,
      canon: true,
      settings: {},
    })
    await setDoc({
      scope: 'resume',
      subject: 'known',
      slug: 'earlier-store-write',
      title: 'Earlier store write',
      body: resumeBody('open', '2026-10-07T13:00:00.000Z'),
    })
    await setDoc({
      scope: 'resume',
      subject: 'known',
      slug: 'later-store-write',
      title: 'Later store write',
      body: resumeBody('open', '2026-10-07T03:00:00.000Z'),
    })
    db()
      .query('UPDATE doc SET updated_at=? WHERE scope=? AND subject=? AND slug=?')
      .run('2026-10-07T12:00:00.000Z', 'resume', 'known', 'earlier-store-write')
    db()
      .query('UPDATE doc SET updated_at=? WHERE scope=? AND subject=? AND slug=?')
      .run('2026-10-07T12:30:00.000Z', 'resume', 'known', 'later-store-write')

    expect(
      (await readOpenResumes(knownRepository)).open.map(({ slug, at }) => ({ slug, at })),
    ).toEqual([
      { slug: 'later-store-write', at: Date.parse('2026-10-07T12:30:00.000Z') },
      { slug: 'earlier-store-write', at: Date.parse('2026-10-07T12:00:00.000Z') },
    ])
  })

  test('indented resume frontmatter cases A-D parse and list, with top-level keys winning', async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'known',
      path: knownRepository,
      stack: null,
      canon: true,
      settings: {},
    })
    const cases = [
      [
        'case-a',
        '---\nmetadata:\n  status: open\n  epic: nested\n---\n\nA',
        { status: 'open', epic: 'nested' },
      ],
      ['case-b', '---\nstatus: open\nepic: flat\n---\n\nB', { status: 'open', epic: 'flat' }],
      [
        'case-c',
        '---\nstatus: open\nmetadata:\n  project: known\n---\n\nC',
        { status: 'open', project: 'known' },
      ],
      [
        'case-d',
        '---\nstatus: open\nproject: a long\n  wrapped value\n---\n\nD',
        { status: 'open', project: 'a long' },
      ],
    ] as const
    for (const [slug, body, expected] of cases) {
      await setDoc({
        scope: 'resume',
        subject: 'known',
        slug,
        title: slug,
        body: resumeBody('open'),
      })
      db()
        .query('UPDATE doc SET body=? WHERE scope=? AND subject=? AND slug=?')
        .run(body, 'resume', 'known', slug)
      expect(parseResumeFrontmatter(body)).toEqual(expected)
    }
    const topWins = '---\nmetadata:\n  status: open\nstatus: consumed\n---\n\nDone'
    expect(parseResumeFrontmatter(topWins)?.status).toBe('consumed')
    await setDoc({
      scope: 'resume',
      subject: 'known',
      slug: 'top-wins',
      title: 'top-wins',
      body: resumeBody('open'),
    })
    db()
      .query('UPDATE doc SET body=? WHERE scope=? AND subject=? AND slug=?')
      .run(topWins, 'resume', 'known', 'top-wins')

    expect(
      (await readOpenResumes(knownRepository)).open.map((resume) => resume.slug).sort(),
    ).toEqual(['case-a', 'case-b', 'case-c', 'case-d'])
  })

  test('consuming a resume brief with no subject resolves the only stored match', async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'known',
      path: knownRepository,
      stack: null,
      canon: true,
      settings: {},
    })
    await setDoc({
      scope: 'resume',
      subject: 'known',
      slug: 'subjectless-consume',
      title: 'Subjectless consume',
      body: resumeBody('open'),
    })

    await expect(consumeDoc('resume', undefined, 'subjectless-consume')).resolves.toMatchObject({
      subject: 'known',
      already_consumed: false,
    })
    await expect(consumeDoc('resume', null, 'subjectless-consume')).rejects.toThrow(
      'no resume/_ doc "subjectless-consume" in the active space',
    )
  })

  test('the last duplicate top-level status controls listing and consumption', async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'known',
      path: knownRepository,
      stack: null,
      canon: true,
      settings: {},
    })
    await setDoc({
      scope: 'resume',
      subject: 'known',
      slug: 'legacy-duplicate',
      title: 'Legacy duplicate',
      body: resumeBody('open'),
    })
    const duplicate = '---\nstatus: consumed\nstatus: open\nepic: demo\n---\n\nNEXT ACTION\n'
    db()
      .query('UPDATE doc SET body=? WHERE scope=? AND subject=? AND slug=?')
      .run(duplicate, 'resume', 'known', 'legacy-duplicate')

    expect(parseResumeFrontmatter(duplicate)?.status).toBe('open')
    expect((await readOpenResumes(knownRepository)).open.map((resume) => resume.slug)).toContain(
      'legacy-duplicate',
    )

    const consumed = await consumeDoc('resume', 'known', 'legacy-duplicate')
    expect(consumed.already_consumed).toBe(false)
    expect(consumed.body).toContain('status: consumed\nstatus: consumed\n')
    expect(parseResumeFrontmatter(consumed.body)?.status).toBe('consumed')
    expect(
      (await readOpenResumes(knownRepository)).open.map((resume) => resume.slug),
    ).not.toContain('legacy-duplicate')
  })

  test('the last nested status controls parsing, listing, and consumption', async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'known',
      path: knownRepository,
      stack: null,
      canon: true,
      settings: {},
    })
    const cases = [
      [
        'nested-open',
        '---\nmetadata:\n  status: consumed\ndetail:\n  status: open\n---\n\nBODY\n',
        'open',
      ],
      [
        'nested-consumed',
        '---\nmetadata:\n  status: open\ndetail:\n  status: consumed\n---\n\nBODY\n',
        'consumed',
      ],
      [
        'quoted-nested-open',
        '---\nmetadata:\n  status: "consumed"\ndetail:\n  status: \'open\'\n---\n\nBODY\n',
        'open',
      ],
      [
        'quoted-nested-consumed',
        '---\nmetadata:\n  status: \'open\'\ndetail:\n  status: "consumed"\n---\n\nBODY\n',
        'consumed',
      ],
    ] as const

    for (const [slug, body, status] of cases) {
      await setDoc({
        scope: 'resume',
        subject: 'known',
        slug,
        title: slug,
        body: resumeBody('open'),
      })
      db()
        .query('UPDATE doc SET body=? WHERE scope=? AND subject=? AND slug=?')
        .run(body, 'resume', 'known', slug)

      expect(parseResumeFrontmatter(body)?.status).toBe(status)
      expect(
        (await readOpenResumes(knownRepository)).open.map((resume) => resume.slug).includes(slug),
      ).toBe(status === 'open')

      const consumed = await consumeDoc('resume', 'known', slug)
      expect(consumed.already_consumed).toBe(status === 'consumed')
      if (status === 'open') {
        expect(parseResumeFrontmatter(consumed.body)?.status).toBe('consumed')
        expect(
          (await readOpenResumes(knownRepository)).open.map((resume) => resume.slug),
        ).not.toContain(slug)
      } else {
        expect(consumed.body).toBe(body)
        expect(consumed.body).not.toContain('consumed_by:')
      }
    }
  })

  test('round-three status forms still resolve and consume correctly', async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'known',
      path: knownRepository,
      stack: null,
      canon: true,
      settings: {},
    })
    const bodies = [
      '---\r\nstatus: "consumed"\r\nstatus: \'open\'\r\n---\r\n\r\nBODY',
      '---\nmetadata:\n  status: consumed\nstatus: open\n---\n\nBODY',
      '---\nstatus: "open"\n---\n\nBODY',
      '---\nmetadata:\n  status: open\n---\n\nBODY',
    ] as const

    for (const [index, body] of bodies.entries()) {
      const slug = `round-three-${index}`
      await setDoc({ scope: 'global', subject: null, slug, title: slug, body })
      expect(parseResumeFrontmatter(body)?.status).toBe('open')
      const consumed = await consumeDoc('global', null, slug)
      expect(consumed.already_consumed).toBe(false)
      expect(parseResumeFrontmatter(consumed.body)?.status).toBe('consumed')
      expect(consumed.body).toContain('consumed_by:')
    }
  })

  test('setDoc refuses a resume without readable top-level status', async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'known',
      path: knownRepository,
      stack: null,
      canon: true,
      settings: {},
    })
    await expect(
      setDoc({
        scope: 'resume',
        subject: 'known',
        slug: 'statusless',
        title: 'Statusless',
        body: '---\nepic: demo\n---\n',
      }),
    ).rejects.toThrow('resume doc "statusless" requires readable top-level YAML frontmatter')
    await expect(
      setDoc({
        scope: 'resume',
        subject: 'known',
        slug: 'nested-only',
        title: 'Nested',
        body: '---\nmetadata:\n  status: open\n---\n',
      }),
    ).rejects.toThrow('"status: open" or "status: consumed"')
  })

  test('setDoc refuses duplicate top-level resume statuses and names the slug', async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'known',
      path: knownRepository,
      stack: null,
      canon: true,
      settings: {},
    })
    await expect(
      setDoc({
        scope: 'resume',
        subject: 'known',
        slug: 'duplicate-status',
        title: 'Duplicate',
        body: '---\nstatus: consumed\nstatus: open\n---\n',
      }),
    ).rejects.toThrow('resume doc "duplicate-status" has more than one top-level status field')
  })

  test('setDoc refuses an unrecognized resume status and names the value and the permitted two', async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'known',
      path: knownRepository,
      stack: null,
      canon: true,
      settings: {},
    })
    await expect(
      setDoc({
        scope: 'resume',
        subject: 'known',
        slug: 'pending-brief',
        title: 'Pending',
        body: resumeBody('pending'),
      }),
    ).rejects.toThrow(
      'resume doc "pending-brief" has unrecognized status "pending"; permitted values are "open" and "consumed"',
    )
  })

  test('setDoc accepts open forms and rewrites already-consumed forms', async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'known',
      path: knownRepository,
      stack: null,
      canon: true,
      settings: {},
    })
    const accepted = [
      ['plain-open', 'open', 'open'],
      ['plain-consumed', 'consumed', 'consumed'],
      ['double-quoted-open', '"open"', 'open'],
      ['single-quoted-open', "'open'", 'open'],
      ['double-quoted-consumed', '"consumed"', 'consumed'],
      ['single-quoted-consumed', "'consumed'", 'consumed'],
    ] as const
    for (const [slug, written, resolved] of accepted) {
      const initial = await setDoc({
        scope: 'resume',
        subject: 'known',
        slug,
        title: slug,
        body: resumeBody(resolved === 'consumed' ? 'open' : written),
      })
      const consumed = resolved === 'consumed' ? await consumeDoc('resume', 'known', slug) : initial
      const doc =
        resolved === 'consumed'
          ? await setDoc({
              scope: 'resume',
              subject: 'known',
              slug,
              title: slug,
              body: resumeBody(written),
              expectedRevision: consumed.revision ?? undefined,
            })
          : initial
      expect(parseResumeFrontmatter(doc.body)?.status).toBe(resolved)
    }
  })

  test('readOpenResumes reports a stored unrecognized status as unreadable rather than dropping it', async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'known',
      path: knownRepository,
      stack: null,
      canon: true,
      settings: {},
    })
    await setDoc({
      scope: 'resume',
      subject: 'known',
      slug: 'pending-brief',
      title: 'Pending',
      body: resumeBody('open'),
    })
    db()
      .query('UPDATE doc SET body=? WHERE scope=? AND subject=? AND slug=?')
      .run(resumeBody('pending'), 'resume', 'known', 'pending-brief')

    expect(await readOpenResumes(knownRepository)).toEqual({
      open: [],
      unreadable: [{ slug: 'pending-brief', reason: 'unrecognized-status' }],
    })
  })

  test(`${PLATFORM_SLUG} doc resumes prints padded columns and is silent when there are none`, async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'known',
      path: knownRepository,
      stack: null,
      canon: true,
      settings: {},
    })
    expect(await readOpenResumes(knownRepository)).toEqual({ open: [], unreadable: [] })
    expect(await readOpenResumes('/nowhere')).toEqual({ open: [], unreadable: [] })
    const now = Date.now()
    await setDoc({
      scope: 'resume',
      subject: 'known',
      slug: 'epic-name',
      title: 'Title here',
      body: resumeBody('open', new Date(now).toISOString()),
    })
    db()
      .query('UPDATE doc SET updated_at=? WHERE scope=? AND subject=? AND slug=?')
      .run(new Date(now).toISOString(), 'resume', 'known', 'epic-name')
    expect(await readOpenResumes(knownRepository, now)).toEqual({
      open: [{ slug: 'epic-name', title: 'Title here', age: '0s', at: now }],
      unreadable: [],
    })
  }, 20_000)

  test(`${PLATFORM_SLUG} doc resumes reports unreadable briefs without changing human stdout`, async () => {
    upsertProject({
      recordId: newRecordId(),
      name: 'known',
      path: knownRepository,
      stack: null,
      canon: true,
      settings: {},
    })
    const invalidBriefs: Array<[string, string]> = [
      ['no-frontmatter', 'BODY'],
      ['no-status', '---\nepic: demo\n---\n\nBODY'],
      ['pending-brief', resumeBody('pending')],
    ]
    for (const [slug, body] of invalidBriefs) {
      await setDoc({
        scope: 'resume',
        subject: 'known',
        slug,
        title: slug,
        body: resumeBody('open'),
      })
      db()
        .query('UPDATE doc SET body=? WHERE scope=? AND subject=? AND slug=?')
        .run(body, 'resume', 'known', slug)
    }
    expect(await readOpenResumes(knownRepository)).toEqual({
      open: [],
      unreadable: [
        { slug: 'no-frontmatter', reason: 'no-frontmatter' },
        { slug: 'no-status', reason: 'no-readable-status' },
        { slug: 'pending-brief', reason: 'unrecognized-status' },
      ],
    })
  })
})
