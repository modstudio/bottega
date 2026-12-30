import { expect, test } from 'bun:test'
import { taskWritingGuide } from '../../shared/task-writing-guide.ts'
import { resolveTrackerAgentActions, TRACKER_PROTOCOLS } from '../../shared/tracker-actions.ts'
import { judgeTaskWrite, TASK_WRITE_MATCHER, type TaskShapeJudgePorts } from './task-shape-judge.ts'

const description = '## Objective\n\nWhat.\n\n## Acceptance criteria\n\n- [ ] Done.'

function judge(tool: string, input: Record<string, unknown>, passed: string[] = []) {
  const counted: string[] = []
  const ports: TaskShapeJudgePorts = {
    exemptTeams: (server) => (server === 'starship' ? ['OPS'] : []),
    pass: (code) => passed.includes(code),
    remedy: (code) => ({ kind: 'edit', text: `override ${code}` }),
    count: (code) => counted.push(code),
  }
  return { ...judgeTaskWrite({ tool_name: tool, tool_input: input }, ports), counted }
}

test('a create is judged on both fields, an absent description included', () => {
  for (const [tool, title] of [
    ['mcp__adanim__task_create', 'title'],
    ['mcp__stopal-dev__task_create', 'title'],
    ['mcp__alephbeis__create-task-tool', 'summary'],
    ['mcp__starship__create-task-tool', 'summary'],
  ] as const) {
    expect(judge(tool, { [title]: 'ok', description }).status).toBe('ok')
    const refused = judge(tool, { [title]: 'x'.repeat(81) })
    expect(refused.counted).toEqual(['task.title-shape', 'task.description-shape'])
    expect(refused.findings.join('\n')).toContain(`'${title}' as one line`)
    expect(refused.findings.join('\n')).toContain('override task.description-shape')
    expect(refused.findings.join('\n').split(taskWritingGuide())).toHaveLength(2)
  }
})

test('an update is judged only on the fields it sends', () => {
  expect(judge('mcp__adanim__task_update', { id: 'a', status: 'done' }).status).toBe('ok')
  expect(judge('mcp__adanim__task_update', { id: 'a', description: null }).counted).toEqual([
    'task.description-shape',
  ])
  expect(judge('mcp__starship__update-task-tool', { id: 'a', summary: '' }).counted).toEqual([
    'task.title-shape',
  ])
})

test('a null title is judged as empty, and a call carrying neither argument is allowed', () => {
  for (const [tool, title] of [
    ['mcp__adanim__task_update', 'title'],
    ['mcp__alephbeis__update-task-tool', 'summary'],
  ] as const)
    expect(judge(tool, { id: 'a', [title]: null }).counted).toEqual(['task.title-shape'])
  for (const tool of ['mcp__other__task_create', 'mcp__other__create-task-tool'])
    for (const input of [{ name: 'x' }, {}])
      expect(judge(tool, input)).toMatchObject({ status: 'ok', counted: [] })
})

test('a patch, rich text or non-text field is refused with its shape code', () => {
  for (const [tool, input, code, field] of [
    ['mcp__adanim__task_update', { description: 5 }, 'task.description-shape', 'description'],
    [
      'mcp__adanim__task_update',
      { description: { type: 'doc' } },
      'task.description-shape',
      'description',
    ],
    [
      'mcp__alephbeis__create-task-tool',
      { summary: 'ok', description: '{"type":"doc","content":[]}' },
      'task.description-shape',
      'description',
    ],
    [
      'mcp__alephbeis__update-task-tool',
      { find: 'x', replace: 'y' },
      'task.description-shape',
      'description',
    ],
    ['mcp__starship__update-task-tool', { summary: 5 }, 'task.title-shape', 'summary'],
    [
      'mcp__starship__update-task-document-tool',
      { find: 'x', replace: '## Status' },
      'task.document-shape',
      'content',
    ],
    [
      'mcp__starship__create-task-document-tool',
      { title: 'Plan', content: '{"type":"doc","content":[]}' },
      'task.document-shape',
      'content',
    ],
    [
      'mcp__stopal__document_update',
      { docType: 'task_doc', content: ['x'] },
      'task.document-shape',
      'content',
    ],
    [
      'mcp__adanim__task_setDocument',
      { kind: 'plan', title: 5, body: 'Steps.' },
      'task.title-shape',
      'title',
    ],
  ] as const) {
    const refused = judge(tool, { id: 'a', ...input })
    expect(refused).toMatchObject({ status: 'refused', counted: [code] })
    expect(refused.findings.join('\n')).toContain(`'${field}'`)
    expect(refused.findings.join('\n')).toContain(`override ${code}`)
    expect(judge(tool, { id: 'a', ...input }, [code])).toMatchObject({ status: 'ok', counted: [] })
  }
  expect(judge('mcp__adanim__task_update', { id: 'a', find: null }).status).toBe('ok')
})

test('each tracker document tool is judged by the argument it sends a body under', () => {
  const long = 'x'.repeat(20_001)
  for (const [tool, input] of [
    ['mcp__adanim__task_addDocument', { id: 'a', title: 'Plan', body: long }],
    ['mcp__adanim__task_setDocument', { id: 'a', kind: 'findings', body: long }],
    ['mcp__stopal__document_create', { docType: 'task_doc', title: 'Plan', content: long }],
    ['mcp__stopal__document_update', { docType: 'task_doc', id: 'a', content: long }],
  ] as const)
    expect(judge(tool, input).counted).toEqual(['task.document-shape'])

  expect(judge('mcp__adanim__task_addDocument', { id: 'a', body: 'x' }).counted).toEqual([
    'task.document-type',
  ])
  const titled = { id: 'a', title: 'What we found', body: 'x' }
  expect(judge('mcp__adanim__task_setDocument', { ...titled, kind: 'findings' }).status).toBe('ok')
  expect(
    judge('mcp__adanim__task_setDocument', { id: 'a', kind: 'findings', body: 'x'.repeat(12_001) })
      .findings[0],
  ).toContain('a research document is at most 12000')
  expect(
    judge('mcp__adanim__task_setDocument', { id: 'a', kind: 'plan', body: '## Current state' })
      .status,
  ).toBe('ok')
})

test('an array-mcp document added with a kind is typed by the kind, not the title', () => {
  const add = 'mcp__adanim__task_addDocument'
  const titled = { id: 'a', title: 'What we found', body: 'x' }
  expect(judge(add, { ...titled, kind: 'findings' }).status).toBe('ok')
  expect(judge(add, { id: 'a', kind: 'plan', body: '## Current state' }).status).toBe('ok')
  expect(
    judge(add, { ...titled, kind: 'findings', body: 'x'.repeat(12_001) }).findings[0],
  ).toContain('a research document is at most 12000')
  expect(judge(add, titled).counted).toEqual(['task.document-type'])
})

test('a general document that does not say it is a task document is not judged', () => {
  for (const docType of ['technical_doc', undefined])
    for (const tool of ['mcp__stopal__document_create', 'mcp__stopal__document_update'])
      expect(judge(tool, { docType, content: '## Status' }).status).toBe('unchecked')
})

test('every tracker protocol document and comment tool is judged or listed with a reason', () => {
  const unjudged: Record<string, string> = {
    task_updateDocument: 'changes only a document role and order',
    [resolveTrackerAgentActions('hub').document!]: 'a hub verb checks its own write',
    [resolveTrackerAgentActions('hub')['document-update']!]: 'a hub verb checks its own write',
    [resolveTrackerAgentActions('hub').comment!]: 'a hub verb checks its own write',
    [resolveTrackerAgentActions('array-mcp').comment!]: 'a CLI verb, not a tracker tool',
  }
  const matcher = new RegExp(TASK_WRITE_MATCHER)
  const missing = TRACKER_PROTOCOLS.flatMap((protocol) => {
    const actions = resolveTrackerAgentActions(protocol)
    const { document, comment } = actions
    return [document, actions['document-update'], comment, actions['comment-update']].filter(
      (name) => name && !unjudged[name] && !matcher.test(`mcp__server__${name}`),
    )
  })
  expect(missing).toEqual([])
})

test('a passed code is neither refused nor counted', () => {
  const passed = judge('mcp__adanim__task_create', { title: 'x'.repeat(81), description }, [
    'task.title-shape',
  ])
  expect(passed).toMatchObject({ status: 'ok', counted: [] })
})

test('an exempt team is not judged, by team on a create or by task key on an update', () => {
  for (const [tool, input] of [
    ['mcp__starship__create-task-tool', { team: 'OPS', summary: '', description: '2 packages' }],
    ['mcp__starship__create-task-tool', { team_id: 'OPS', summary: '', description: '2 packages' }],
    ['mcp__starship__update-task-tool', { id: 'OPS-7027', description: '2 packages' }],
  ] as const) {
    const skipped = judge(tool, input)
    expect(skipped).toMatchObject({ status: 'unchecked', findings: [], counted: [] })
    expect(skipped.reason).toContain('team OPS')
  }
})

test('another team, a UUID, another case and another project stay judged', () => {
  for (const [tool, input] of [
    ['mcp__starship__create-task-tool', { team: 'STAR', summary: 'ok' }],
    ['mcp__starship__create-task-tool', { team: 'ops', summary: 'ok' }],
    ['mcp__starship__update-task-tool', { id: 'OPSX-1', description: 'x' }],
    [
      'mcp__starship__update-task-tool',
      { id: '01a2ab0d-4df8-7661-bd19-55d82bc3761a', description: 'x' },
    ],
    ['mcp__alephbeis__create-task-tool', { team: 'OPS', summary: 'ok' }],
  ] as const)
    expect(judge(tool, input).status).toBe('refused')
})

test('a tracker document is typed by its title and bounded by the document rules', () => {
  for (const server of ['alephbeis', 'starship']) {
    const create = `mcp__${server}__create-task-document-tool`
    expect(judge(create, { task_id: 'STAR-1', title: 'plan', content: 'Steps.' }).status).toBe('ok')
    const refused = judge(create, {
      task_id: 'STAR-1',
      title: 'STAR-1 Notes',
      content: '## Status',
    })
    expect(refused.counted).toEqual(['task.document-type', 'task.document-shape'])
    expect(refused.findings.join('\n')).toContain(
      'Requirements, Plan, Research, Acceptance, Decisions, Sketch',
    )
    expect(judge(create, { task_id: 'STAR-1', content: 'x' }).counted).toEqual([
      'task.document-type',
    ])
    expect(judge(create, { title: 'Plan', type: 'decisions' }).status).toBe('ok')
    expect(judge(create, { title: 'Plan', type: 'requirements' }).status).toBe('refused')
    expect(judge(create, { title: 'Decisions', content: '## Why' }).status).toBe('ok')
    expect(judge(create, { title: 'Sketch', content: 'x'.repeat(10_001) }).counted).toEqual([
      'task.document-shape',
    ])
  }
})

test('a tracker document update is judged on what it sends', () => {
  const update = 'mcp__starship__update-task-document-tool'
  expect(judge(update, { document_id: 'a', content: 'x'.repeat(20_001) }).counted).toEqual([
    'task.document-shape',
  ])
  expect(
    judge('mcp__starship__create-task-document-tool', {
      task_id: 'OPS-12',
      title: 'Daily notes',
    }).reason,
  ).toContain('team OPS')
})

test('a description over length says which document takes long material', () => {
  const refused = judge('mcp__adanim__task_update', { id: 'a', description: 'x'.repeat(2001) })
  expect(refused.findings.join('\n')).toContain('Research (findings, evidence')
})

test('a comment over the cap or not markdown is refused on create and update', () => {
  for (const [tool, input] of [
    ['mcp__starship__create-task-comment-tool', { task_id: 'STAR-1', content: 'x'.repeat(1001) }],
    ['mcp__starship__update-task-comment-tool', { task_id: 'STAR-1', content: { type: 'doc' } }],
    ['mcp__stopal__comment_add', { entityType: 'task', entityId: 'a', body: 'x'.repeat(1001) }],
    ['mcp__stopal__comment_update', { id: 'a', body: '{"type":"doc","content":[]}' }],
  ] as const) {
    const refused = judge(tool, input)
    expect(refused).toMatchObject({ status: 'refused', counted: ['task.comment-shape'] })
    expect(refused.findings.join('\n')).toContain('override task.comment-shape')
    expect(judge(tool, input, ['task.comment-shape']).status).toBe('ok')
  }
  expect(judge('mcp__stopal__comment_add', { entityId: 'a', body: 'x'.repeat(1000) }).status).toBe(
    'ok',
  )
})

test('a comment of an exempt team is not judged, by task_id or entityId', () => {
  for (const [tool, input] of [
    ['mcp__starship__create-task-comment-tool', { task_id: 'OPS-1', content: 'x'.repeat(1001) }],
    ['mcp__starship__comment_add', { entityId: 'OPS-1', body: 'x'.repeat(1001) }],
  ] as const)
    expect(judge(tool, input).status).toBe('unchecked')
})
