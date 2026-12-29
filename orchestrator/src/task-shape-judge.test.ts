import { expect, test } from 'bun:test'
import { taskWritingGuide } from '../../shared/task-writing-guide.ts'
import { judgeTaskWrite, type TaskShapeJudgePorts } from './task-shape-judge.ts'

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

test('what cannot be judged is allowed and says so', () => {
  for (const description of [5, false, { type: 'doc' }])
    expect(judge('mcp__adanim__task_update', { id: 'a', description })).toMatchObject({
      status: 'unchecked',
      counted: [],
    })
  const patch = judge('mcp__alephbeis__update-task-tool', { id: 'a', find: 'x', replace: 'y' })
  expect(patch).toMatchObject({ status: 'unchecked', findings: [] })
  expect(patch.reason).toContain('find/replace patch')
  const rich = judge('mcp__alephbeis__create-task-tool', {
    summary: 'ok',
    description: '{"type":"doc","content":[]}',
  })
  expect(rich).toMatchObject({ status: 'unchecked', findings: [] })
  expect(rich.reason).toContain('ProseMirror')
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

test('a tracker document update is judged on what it sends, and a patch says it was not', () => {
  const update = 'mcp__starship__update-task-document-tool'
  expect(judge(update, { document_id: 'a', content: 'x'.repeat(20_001) }).counted).toEqual([
    'task.document-shape',
  ])
  const patch = judge(update, { document_id: 'a', find: 'x', replace: '## Status' })
  expect(patch).toMatchObject({ status: 'unchecked', counted: [] })
  expect(patch.reason).toContain('find/replace patch')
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
