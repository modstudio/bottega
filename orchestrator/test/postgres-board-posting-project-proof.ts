import { expect, test } from 'bun:test'
import { newRecordId } from '../../shared/record/schema.ts'
import { expiresAt, json, notice, headers as requestHeaders } from './postgres-board-api-values.ts'
import { registerHostedProjectIdentityProof } from './postgres-sync-authorization-proof.ts'

const AMBIGUOUS_PROJECT = 'board-api-ambiguous'
const AMBIGUOUS_PROJECT_A = '03990000-0000-7000-8000-000000000017'
const AMBIGUOUS_PROJECT_B = '03990000-0000-7000-8000-000000000018'

export function registerBoardPostingProjectProof(input: {
  origin: () => string
  spaceIdForToken(token: string): string
  tokenA: () => string
  tokenB: () => string
  tokenD: () => string
  post: (token: string, body: Record<string, unknown>) => Promise<Response>
  caseSession: (label: string) => string
  succeeds: (user: string, password: string, source: string) => string
  project: string
  projectTwo: string
  originProject: string
  projectId: string
  projectTwoId: string
  originProjectId: string
}): void {
  const headers = (token: string) => requestHeaders(token, input.spaceIdForToken(token))

  registerHostedProjectIdentityProof({
    origin: input.origin,
    token: input.tokenA,
    existingProjectId: input.projectId,
    admin: (statement) => input.succeeds('postgres', 'postgres', statement),
    caseSession: input.caseSession,
  })

  test('a user bound through the API sees a project in a second space', async () => {
    const token = input.tokenA()
    const switched = await fetch(`${input.origin()}/v1/active-space`, {
      method: 'PUT',
      headers: headers(token),
      body: JSON.stringify({ spaceId: input.spaceIdForToken(token) }),
    })
    expect(switched.status).toBe(200)
    const id = newRecordId()
    const posted = await input.post(
      token,
      notice(id, `project:${input.projectTwo}`, input.caseSession('second-space'), {
        projectId: input.projectTwoId,
      }),
    )
    expect(posted.status).toBe(200)
    const thread = await fetch(`${input.origin()}/v1/board/threads/${id}`, {
      headers: headers(token),
    })
    expect(thread.status).toBe(200)
  })

  test('a row-level security denial is a named refusal not a server error', async () => {
    const posted = await input.post(
      input.tokenD(),
      notice(newRecordId(), `project:${input.project}`, input.caseSession('rls-denial'), {
        projectId: input.projectId,
      }),
    )
    expect(posted.status).toBe(400)
    expect(JSON.stringify(await posted.json())).toContain('row-level security')
  })

  test('plain architects duplicate identity includes the posting project', async () => {
    const session = input.caseSession('architects-project-duplicate')
    const firstId = newRecordId()
    const secondId = newRecordId()
    const content = {
      kind: 'notice',
      audience: 'architects',
      title: 'Same architects notice',
      body: 'Same architects body.',
      expiresAt,
      authorSession: session,
    }
    const first = await input.post(input.tokenA(), {
      ...content,
      id: firstId,
      project: input.project,
      projectId: input.projectId,
    })
    const second = await input.post(input.tokenA(), {
      ...content,
      id: secondId,
      project: input.projectTwo,
      projectId: input.projectTwoId,
    })
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect((await json(first)).id).toBe(firstId)
    expect((await json(second)).id).toBe(secondId)
  })

  test('posting projects survive post and reply, stay flagged when hidden, and clear on removal', async () => {
    const rootId = newRecordId()
    const replyId = newRecordId()
    const rootResponse = await input.post(input.tokenA(), {
      ...notice(rootId, 'spaces', input.caseSession('posting-project-root')),
      project: input.originProject,
      projectId: input.originProjectId,
    })
    expect(rootResponse.status).toBe(200)
    const root = await json(rootResponse)
    expect((root.origin as Record<string, unknown>).project).toBe(input.originProject)
    expect((root.origin as Record<string, unknown>).projectId).toBe(input.originProjectId)
    expect((root.origin as Record<string, unknown>).projectStored).toBe(true)

    const replyResponse = await fetch(`${input.origin()}/v1/board/messages/${rootId}/replies`, {
      method: 'POST',
      headers: headers(input.tokenB()),
      body: JSON.stringify({
        id: replyId,
        body: 'Reply with its own posting project.',
        authorSession: input.caseSession('posting-project-reply'),
        project: input.project,
        projectId: input.projectId,
      }),
    })
    expect(replyResponse.status).toBe(200)
    const reply = await json(replyResponse)
    expect((reply.origin as Record<string, unknown>).project).toBe(input.project)
    expect((reply.origin as Record<string, unknown>).projectStored).toBe(true)

    const hiddenResponse = await fetch(`${input.origin()}/v1/board/threads/${rootId}`, {
      headers: headers(input.tokenD()),
    })
    expect(hiddenResponse.status).toBe(200)
    const hidden = await json(hiddenResponse)
    const hiddenOrigin = ((hidden.root as Record<string, unknown>).origin ?? {}) as Record<
      string,
      unknown
    >
    expect(hiddenOrigin.project).toBeNull()
    expect(hiddenOrigin.projectStored).toBe(true)

    expect(
      input
        .succeeds(
          'postgres',
          'postgres',
          `SELECT author_project_id FROM board_message WHERE id='${rootId}';
         SELECT author_project_id FROM board_message WHERE id='${replyId}';`,
        )
        .split('\n'),
    ).toEqual([input.originProjectId, input.projectId])
    input.succeeds(
      'postgres',
      'postgres',
      `DELETE FROM project WHERE id='${input.originProjectId}';`,
    )
    expect(
      input.succeeds(
        'postgres',
        'postgres',
        `SELECT author_project_id IS NULL FROM board_message WHERE id='${rootId}';`,
      ),
    ).toBe('t')
    const clearedResponse = await fetch(`${input.origin()}/v1/board/threads/${rootId}`, {
      headers: headers(input.tokenA()),
    })
    expect(clearedResponse.status).toBe(200)
    const cleared = await json(clearedResponse)
    const clearedOrigin = (cleared.root as { origin: Record<string, unknown> }).origin
    expect(clearedOrigin.projectId).toBeNull()
  })

  test('a duplicate project name is addressed by id without weakening project-scoped audiences', async () => {
    input.succeeds(
      'postgres',
      'postgres',
      `INSERT INTO project (id,space_id,name,key_prefixes,created_at) VALUES
       ('${AMBIGUOUS_PROJECT_A}',(SELECT space_id FROM project WHERE id='${input.projectId}'),
        '${AMBIGUOUS_PROJECT}',ARRAY['BAPI3'],now()),
       ('${AMBIGUOUS_PROJECT_B}',(SELECT space_id FROM project WHERE name='${input.projectTwo}'),
        '${AMBIGUOUS_PROJECT}',ARRAY['BAPI4'],now());`,
    )
    const rootId = newRecordId()
    const replyId = newRecordId()
    const sessionResponse = await input.post(input.tokenA(), {
      ...notice(
        rootId,
        `session:${input.caseSession('ambiguous-recipient')}`,
        input.caseSession('ambiguous-root'),
      ),
      project: AMBIGUOUS_PROJECT,
      projectId: AMBIGUOUS_PROJECT_A,
    })
    expect(sessionResponse.status).toBe(200)
    const root = await json(sessionResponse)
    expect((root.origin as Record<string, unknown>).project).toBe(AMBIGUOUS_PROJECT)
    expect((root.origin as Record<string, unknown>).projectStored).toBe(true)
    const resent = await input.post(input.tokenA(), {
      ...notice(
        rootId,
        `session:${input.caseSession('ambiguous-recipient')}`,
        input.caseSession('ambiguous-root'),
      ),
      project: AMBIGUOUS_PROJECT,
      projectId: AMBIGUOUS_PROJECT_A,
    })
    expect(resent.status).toBe(200)
    expect((await json(resent)).id).toBe(rootId)

    const replyResponse = await fetch(`${input.origin()}/v1/board/messages/${rootId}/replies`, {
      method: 'POST',
      headers: headers(input.tokenA()),
      body: JSON.stringify({
        id: replyId,
        body: 'Reply from an ambiguous posting project.',
        authorSession: input.caseSession('ambiguous-reply'),
        project: AMBIGUOUS_PROJECT,
        projectId: AMBIGUOUS_PROJECT_A,
      }),
    })
    expect(replyResponse.status).toBe(200)
    const reply = await json(replyResponse)
    expect((reply.origin as Record<string, unknown>).project).toBe(AMBIGUOUS_PROJECT)
    expect((reply.origin as Record<string, unknown>).projectStored).toBe(true)

    const architectsResponse = await input.post(input.tokenA(), {
      ...notice(newRecordId(), 'architects', input.caseSession('ambiguous-architects')),
      project: AMBIGUOUS_PROJECT,
      projectId: AMBIGUOUS_PROJECT_A,
    })
    expect(architectsResponse.status).toBe(200)
    const architects = await json(architectsResponse)
    expect((architects.origin as Record<string, unknown>).project).toBe(AMBIGUOUS_PROJECT)
    expect((architects.origin as Record<string, unknown>).projectStored).toBe(true)

    for (const audience of [`project:${AMBIGUOUS_PROJECT}`, `architects:${AMBIGUOUS_PROJECT}`]) {
      const scoped = await input.post(input.tokenA(), {
        ...notice(
          newRecordId(),
          audience,
          input.caseSession(`ambiguous-${audience.split(':')[0]}`),
        ),
        project: AMBIGUOUS_PROJECT,
        projectId: AMBIGUOUS_PROJECT_A,
      })
      expect(scoped.status).toBe(200)
    }

    expect(
      input
        .succeeds(
          'postgres',
          'postgres',
          `SELECT author_project_id IS NULL FROM board_message
         WHERE id IN ('${rootId}','${replyId}') ORDER BY id;`,
        )
        .split('\n'),
    ).toEqual(['f', 'f'])
  })
}
