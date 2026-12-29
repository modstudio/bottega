import { expect, test } from 'bun:test'
import { commandSpaces } from '../../../shared/command-space.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { migratedTestDatabase } from '../database/test-database.fixture.ts'
import { type OpenSession, writeSessionBrief } from './session-brief.ts'

test('session owner commands guard dispatch and store the brief in a non-active space', async () => {
  const cases = {
    'session brief': async () => {
      using database = migratedTestDatabase()
      const home = newRecordId()
      const team = newRecordId()
      database
        .query('INSERT INTO project (record_id,name,path,canon,settings) VALUES (?,?,?,1,?)')
        .run(newRecordId(), 'team-project', '/fixture/team', JSON.stringify({ space: 'team' }))
      const session: OpenSession = {
        session: 'brief-space-fixture',
        harness: 'claude-code',
        pid: 42,
        presence: {
          session: 'brief-space-fixture',
          project: 'team-project',
          cwd: '/fixture/team',
          currentTask: 'DEV-3089',
        },
      }
      const client = createMemoryRecordApiClient()
      const identity = await client.whoami()
      let membershipAvailable = true
      installRecordApiClient({
        ...client,
        async whoami() {
          if (!membershipAvailable) throw new Error('unexpected membership read')
          return {
            ...identity,
            activeSpaceId: home,
            personalSpaceId: home,
            memberships: [
              { slug: 'home', space_id: home, permission: 'write' },
              { slug: 'team', space_id: team, permission: 'write' },
            ],
          }
        },
      })
      const briefs = new Map([[home, 'existing home brief']])
      const dependencies: NonNullable<Parameters<typeof writeSessionBrief>[1]> = {
        database,
        open: () => [session],
        gather: async () => ({
          session,
          cursors: [],
          context: [],
          cleared: [],
          transcriptPath: '/fixture/transcript.jsonl',
          transcriptExcerpt: 'team work',
        }),
        read: async (_project, _slug, selected) =>
          briefs.has(selected?.spaceId ?? '') ? { writtenWithoutSession: false } : null,
        dispatch: async (_job, _prompt, options) => {
          expect(options.cwd).toBe('/fixture/team')
          return 'brief-run'
        },
        collect: async () => ({
          kind: 'finished',
          runs: [
            {
              requestedId: 'brief-run',
              finalId: 'brief-run',
              status: 'ok',
              output: 'NEXT ACTION: Keep the team brief.',
              error: null,
              exitCode: 0,
              failureKind: null,
              ok: true,
              line: 'ok',
              attempts: [],
              observedDead: false,
            },
          ],
        }),
        write: async (input, selected) => {
          briefs.set(selected?.spaceId ?? 'untyped', input.body)
          return {
            ...input,
            subject: input.subject ?? null,
            scope: 'resume',
            delivery: 'demand',
            record_id: newRecordId(),
            owner: null,
            project_record_id: null,
            audiences: ['technical'],
            featured: false,
            status: 'current',
            kind: 'working',
            form: null,
            article_subject_id: null,
            articleSubject: null,
            relatedSubjects: [],
            sourceFiles: [],
            checkedAgainstCommit: null,
            summary: null,
            replacement_slug: null,
            parent_record_id: null,
            parent_slug: null,
            position: 0,
            created_at: '',
            updated_at: '',
            revision: null,
          }
        },
      }
      try {
        await expect(
          writeSessionBrief(session.session, {
            ...dependencies,
            space: 'home',
            read: async () => {
              throw new Error('unexpected brief read')
            },
            dispatch: async () => {
              throw new Error('unexpected dispatch')
            },
          }),
        ).rejects.toThrow('belongs to space team; retry with --space team')
        expect([...briefs]).toEqual([[home, 'existing home brief']])
        const result = await writeSessionBrief(session.session, { ...dependencies, space: team })
        expect(result.brief).toMatchObject({ subject: 'team-project', slug: 'auto-dev-3089' })
        expect(briefs.get(team)).toContain('NEXT ACTION: Keep the team brief.')
        expect(briefs.get(home)).toBe('existing home brief')
        membershipAvailable = false
        await writeSessionBrief(session.session, dependencies)
        expect(briefs.get('untyped')).toContain('NEXT ACTION: Keep the team brief.')
      } finally {
        installRecordApiClient(null)
      }
    },
  }
  expect(
    Object.entries(commandSpaces)
      .filter(([name, mode]) => name.startsWith('session ') && mode === 'owner')
      .map(([name]) => name),
  ).toEqual(Object.keys(cases))
  for (const check of Object.values(cases)) await check()
})
