import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  BOARD_ACK_STOP_BLOCKS,
  BOARD_PRESENCE_REFRESH_SECONDS,
  BOARD_PUSH_REFRESH_SECONDS,
  BOARD_PUSH_REMIND_SECONDS,
  BOARD_PUSH_RETRY_SECONDS,
  BOARD_PUSH_SLOW_TIMEOUT_SECONDS,
} from '../board/board-delivery.ts'
import {
  CONTEXT_REVIEW_HOOK_TIMEOUT_SECONDS,
  CONTEXT_REVIEW_MIN_MS,
} from '../session/context-review-decision.ts'
import {
  commandNamesHookScript,
  productHookDeclarations,
  withMachineProductHooks,
} from './settings-machine-hooks.ts'

const ASSET_ROOT = '/installed/product'
const DATABASE = '/state/orchestrator/orchestrator.db'
const RUNTIME = {
  executable: join(ASSET_ROOT, 'bin', PLATFORM_SLUG),
  scriptPath: (file: string) => join(ASSET_ROOT, 'orchestrator', 'hooks', file),
}
const OLD_ROOT = '/Users/operator/Projects/bottega'
const command = (file: string) => `python3 ${OLD_ROOT}/orchestrator/hooks/${file}`
const handler = (file: string, extra: Record<string, unknown> = {}) => ({
  type: 'command',
  command: command(file),
  ...extra,
})

const profileHooks = {
  PreToolUse: [
    { matcher: 'Agent|Task|Workflow', hooks: [handler('block-agent.py')] },
    {
      matcher: 'Bash',
      hooks: [
        handler('no-attribution.py'),
        handler('bun-cache-guard.py'),
        handler('git-guard.py', { if: 'Bash(git:*)' }),
      ],
    },
  ],
  SubagentStart: [{ matcher: '*', hooks: [handler('block-agent.py')] }],
  PostToolUse: [
    {
      matcher: 'Bash',
      hooks: [
        handler('heartbeat-remind.py', { if: `Bash(${PLATFORM_SLUG} run start:*)` }),
        handler('heartbeat-remind.py', {
          if: `Bash(${OLD_ROOT}/bin/${PLATFORM_SLUG} run start:*)`,
        }),
      ],
    },
  ],
  Stop: [
    {
      hooks: [
        handler('score-reminder.py'),
        handler('heartbeat-guard.py'),
        handler('workflow-cursor-reminder.py'),
      ],
    },
  ],
  SessionStart: [
    {
      hooks: [
        handler('session-brief.py'),
        handler('session-start.py'),
        handler('workflow-cursor-reminder.py'),
      ],
    },
  ],
  UserPromptSubmit: [{ hooks: [handler('session-prompt.py')] }],
  PreCompact: [{ hooks: [handler('context-precompact.py')] }],
}

function render(hooks: unknown) {
  return withMachineProductHooks(
    { permissions: {}, hooks },
    { subagentHooks: 'on' },
    DATABASE,
    'on',
    RUNTIME,
  )
}

test('hook script command recognition requires both token boundaries', () => {
  const file = 'git-guard.py'
  const cases = [
    {
      name: 'rejects a longer root ending with the install root',
      actual: () =>
        commandNamesHookScript(
          `python3 /prefix${ASSET_ROOT}/orchestrator/hooks/${file}`,
          file,
          ASSET_ROOT,
        ),
      expected: false,
    },
    {
      name: 'rejects a script name extended by a suffix',
      actual: () =>
        commandNamesHookScript(
          `python3 ${ASSET_ROOT}/orchestrator/hooks/${file}.bak`,
          file,
          ASSET_ROOT,
        ),
      expected: false,
    },
    {
      name: 'accepts the rendered quoted form',
      actual: () =>
        commandNamesHookScript(
          `python3 '${ASSET_ROOT}/orchestrator/hooks/${file}'`,
          file,
          ASSET_ROOT,
        ),
      expected: true,
    },
    {
      name: 'accepts an unquoted form followed by an argument',
      actual: () =>
        commandNamesHookScript(
          `python3 ${ASSET_ROOT}/orchestrator/hooks/${file} --check`,
          file,
          ASSET_ROOT,
        ),
      expected: true,
    },
    {
      name: 'declared hooks are recognized under any root',
      actual: () =>
        render({
          PreToolUse: [{ matcher: 'Bash', hooks: [handler(file)] }],
        }).superseded.some((hook) => hook.script === file),
      expected: true,
    },
  ]

  for (const item of cases) expect(item.actual(), item.name).toBe(item.expected)
})

test('typed profile hooks and an empty profile render the same canonical product hooks', () => {
  const fromProfile = render(profileHooks)
  const fromEmpty = render({})
  expect(fromProfile.settings.hooks).toEqual(fromEmpty.settings.hooks)

  const commands = JSON.stringify(fromProfile.settings.hooks)
  const groups = Object.values(
    fromProfile.settings.hooks as Record<string, Array<{ hooks: unknown[] }>>,
  ).flat()
  expect(groups.flatMap((group) => group.hooks)).toHaveLength(30)
  expect(commands).not.toContain(OLD_ROOT)
  expect(commands.match(/git-guard\.py/g)).toHaveLength(1)
  expect(commands.match(/protect-main-checkout\.py/g)).toHaveLength(2)
  expect(commands.match(/heartbeat-remind\.py/g)).toHaveLength(9)
  expect(
    commands.match(/BOTTEGA_ORCHESTRATOR_DB='\/state\/orchestrator\/orchestrator\.db'/g),
  ).toHaveLength(30)
  expect(commands.match(/BOTTEGA_GLOBAL_USE=on/g)).toHaveLength(30)
  for (const verb of ['run start', 'board ask', 'board post']) {
    expect(commands).toContain(`Bash(${PLATFORM_SLUG} ${verb}:*)`)
    expect(commands).toContain(`Bash(./bin/${PLATFORM_SLUG} ${verb}:*)`)
    expect(commands).toContain(`Bash(${ASSET_ROOT}/bin/${PLATFORM_SLUG} ${verb}:*)`)
  }
  expect(commands).not.toContain('Bash(orch')
  expect(commands).not.toContain(['bin', 'orch'].join('/'))
})

test('subagent hook option controls both blocking and audit declarations', () => {
  expect(
    productHookDeclarations(undefined).filter((hook) => hook.script === 'block-agent.py'),
  ).toEqual([])
  expect(
    productHookDeclarations({ subagentHooks: 'on' }).filter(
      (hook) => hook.script === 'block-agent.py',
    ),
  ).toHaveLength(2)
})

test('unrelated profile handlers survive unchanged and in place', () => {
  const before = { type: 'command', command: 'notify-before' }
  const after = { type: 'command', command: 'notify-after' }
  const result = render({
    PreToolUse: [{ matcher: 'Bash', hooks: [before, handler('git-guard.py'), after] }],
  })
  const firstGroup = (result.settings.hooks as Record<string, Array<Record<string, unknown>>>)
    .PreToolUse?.[0]
  expect(firstGroup).toEqual({ matcher: 'Bash', hooks: [before, after] })
})

test('git guard covers every Bash command and has no condition', () => {
  const hooks = render({}).settings.hooks as Record<
    string,
    Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>
  >
  const preToolUse = hooks.PreToolUse ?? []
  const guard = preToolUse
    .flatMap((group) => group.hooks)
    .find((item) => String(item.command).includes('/git-guard.py'))
  expect(preToolUse.find((group) => group.hooks.includes(guard!))?.matcher).toBe('Bash')
  expect(guard).not.toHaveProperty('if')
})

test('test substance guard covers every editor tool from the rendered install', () => {
  const hooks = render({}).settings.hooks as Record<
    string,
    Array<{ matcher?: string; hooks: Array<{ command: string; type: string }> }>
  >
  const group = hooks.PreToolUse?.find((item) => item.matcher === 'Write|Edit|MultiEdit')
  expect(group?.hooks).toEqual([
    {
      type: 'command',
      command: `BOTTEGA_BIN='${ASSET_ROOT}/bin/${PLATFORM_SLUG}' BOTTEGA_ORCHESTRATOR_DB='${DATABASE}' BOTTEGA_GLOBAL_USE=on python3 '${ASSET_ROOT}/orchestrator/hooks/board-head-guard.py'`,
    },
    {
      type: 'command',
      command: `BOTTEGA_BIN='${ASSET_ROOT}/bin/${PLATFORM_SLUG}' BOTTEGA_ORCHESTRATOR_DB='${DATABASE}' BOTTEGA_GLOBAL_USE=on python3 '${ASSET_ROOT}/orchestrator/hooks/test-substance-guard.py'`,
    },
    {
      type: 'command',
      command: `BOTTEGA_BIN='${ASSET_ROOT}/bin/${PLATFORM_SLUG}' BOTTEGA_ORCHESTRATOR_DB='${DATABASE}' BOTTEGA_GLOBAL_USE=on python3 '${ASSET_ROOT}/orchestrator/hooks/hub-import-guard.py'`,
    },
  ])
})

test('the task shape guard covers the task write tools on any MCP server', () => {
  const hooks = render({}).settings.hooks as Record<
    string,
    Array<{ matcher?: string; hooks: Array<{ command: string }> }>
  >
  const matcher = new RegExp(
    hooks.PreToolUse!.find((group) => group.hooks[0]!.command.includes('task-shape-guard.py'))!
      .matcher!,
  )
  for (const tool of [
    'mcp__adanim__task_create',
    'mcp__stopal__task_update',
    'mcp__alephbeis__create-task-tool',
    'mcp__starship-dev__update-task-tool',
    'mcp__another-server__task_create',
    'mcp__alephbeis__create-task-document-tool',
    'mcp__starship__update-task-document-tool',
    'mcp__starship__create-task-comment-tool',
    'mcp__stopal__comment_update',
  ])
    expect(matcher.test(tool)).toBe(true)
  for (const tool of ['mcp__adanim__task_list', 'mcp__adanim__comment_list', 'Write'])
    expect(matcher.test(tool)).toBe(false)
})

test('product hook rendering is a fixed point', () => {
  const first = render({})
  const second = withMachineProductHooks(
    first.settings,
    { subagentHooks: 'on' },
    DATABASE,
    'on',
    RUNTIME,
  )
  expect(second.settings.hooks).toEqual(first.settings.hooks)
})

test('global use off is rendered into every product hook command', () => {
  const hooks = withMachineProductHooks(
    { permissions: {}, hooks: {} },
    { subagentHooks: 'on' },
    DATABASE,
    'off',
    RUNTIME,
  ).settings.hooks
  const commands = JSON.stringify(hooks)
  expect(commands.match(/BOTTEGA_GLOBAL_USE=off/g)).toHaveLength(30)
})

test('superseded handlers name exactly the removed profile entries', () => {
  expect(render(profileHooks).superseded).toEqual([
    { event: 'PreToolUse', matcher: 'Agent|Task|Workflow', script: 'block-agent.py' },
    { event: 'PreToolUse', matcher: 'Bash', script: 'no-attribution.py' },
    { event: 'PreToolUse', matcher: 'Bash', script: 'bun-cache-guard.py' },
    { event: 'PreToolUse', matcher: 'Bash', script: 'git-guard.py' },
    { event: 'SubagentStart', matcher: '*', script: 'block-agent.py' },
    ...Array.from({ length: 2 }, () => ({
      event: 'PostToolUse',
      matcher: 'Bash',
      script: 'heartbeat-remind.py' as const,
    })),
    { event: 'Stop', script: 'score-reminder.py' },
    { event: 'Stop', script: 'heartbeat-guard.py' },
    { event: 'Stop', script: 'workflow-cursor-reminder.py' },
    { event: 'SessionStart', script: 'session-brief.py' },
    { event: 'SessionStart', script: 'session-start.py' },
    { event: 'SessionStart', script: 'workflow-cursor-reminder.py' },
    { event: 'UserPromptSubmit', script: 'session-prompt.py' },
    { event: 'PreCompact', script: 'context-precompact.py' },
  ])
})

test('board hook commands preserve their environment and timeout', () => {
  const hooks = render({}).settings.hooks as Record<
    string,
    Array<{ matcher?: string; hooks: Array<{ command: string; timeout?: number }> }>
  >
  const boardHooks = Object.values(hooks)
    .flat()
    .flatMap((group) => group.hooks)
    .filter((hook) => hook.command.includes('BOARD_PUSH_REFRESH_SECONDS='))
  expect(boardHooks).toHaveLength(5)
  for (const hook of boardHooks) {
    expect(hook.command).toContain(`BOARD_PUSH_REFRESH_SECONDS=${BOARD_PUSH_REFRESH_SECONDS}`)
    expect(hook.command).toContain(`BOARD_PUSH_REMIND_SECONDS=${BOARD_PUSH_REMIND_SECONDS}`)
    expect(hook.command).toContain(`BOARD_PUSH_RETRY_SECONDS=${BOARD_PUSH_RETRY_SECONDS}`)
    expect(hook.command).toContain(
      `BOARD_PRESENCE_REFRESH_SECONDS=${BOARD_PRESENCE_REFRESH_SECONDS}`,
    )
    expect(hook.command).toContain(`BOARD_ACK_STOP_BLOCKS=${BOARD_ACK_STOP_BLOCKS}`)
    expect(hook.command).toContain(
      `BOARD_PUSH_SLOW_TIMEOUT_SECONDS=${BOARD_PUSH_SLOW_TIMEOUT_SECONDS}`,
    )
    if (hook.command.includes('board-interrupt.py') || hook.command.includes('board-ack-guard.py'))
      expect(hook.timeout).toBe(Math.ceil(BOARD_PUSH_SLOW_TIMEOUT_SECONDS + 1))
    if (hook.command.includes('context-review.py')) {
      expect(hook.timeout).toBe(CONTEXT_REVIEW_HOOK_TIMEOUT_SECONDS + 1)
      expect(hook.command).toContain(
        `CONTEXT_REVIEW_HOOK_TIMEOUT_SECONDS=${CONTEXT_REVIEW_HOOK_TIMEOUT_SECONDS}`,
      )
      expect(hook.command).toContain(`CONTEXT_REVIEW_MIN_MS=${CONTEXT_REVIEW_MIN_MS}`)
    }
  }
  const stopSummary = boardHooks.find((hook) => hook.command.includes('stop-summary.py'))
  expect(stopSummary?.command).toContain('BOTTEGA_BOARD_HOOK_STATE=')
  const cursorReminders = boardHooks.filter((hook) =>
    hook.command.includes('workflow-cursor-reminder.py'),
  )
  expect(cursorReminders).toHaveLength(1)
  for (const hook of cursorReminders) expect(hook.command).toContain('BOTTEGA_BOARD_HOOK_STATE=')
})

test('Stop has one summary hook and neither superseded Stop hook', () => {
  const hooks = render({}).settings.hooks as Record<
    string,
    Array<{ hooks: Array<{ command: string }> }>
  >
  const commands = (hooks.Stop ?? []).flatMap((group) => group.hooks).map((hook) => hook.command)
  expect(commands.filter((value) => value.includes('stop-summary.py'))).toHaveLength(1)
  expect(commands.some((value) => value.includes('score-reminder.py'))).toBe(false)
  expect(commands.some((value) => value.includes('workflow-cursor-reminder.py'))).toBe(false)
})
