// concern: settings-machine-hooks
/** Pure declaration and merge of product-owned machine hooks. */

import { dirname, join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { shellQuote } from '../../../shared/shell-quote.ts'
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
  isPlainObject,
  type OwnedSettings,
  type SubagentHooksChoice,
  subagentBlockingOn,
  subagentHooksOptions,
} from './settings.ts'

export const SCRIPT_FILES = [
  'block-agent.py',
  'no-attribution.py',
  'bun-cache-guard.py',
  'git-guard.py',
  'protect-main-checkout.py',
  'heartbeat-remind.py',
  'board-interrupt.py',
  'stop-summary.py',
  'heartbeat-guard.py',
  'workflow-cursor-reminder.py',
  'board-ack-guard.py',
  'session-brief.py',
  'session-start.py',
  'context-precompact.py',
  'context-review.py',
  'board-head-guard.py',
  'test-substance-guard.py',
  'hub-import-guard.py',
  'task-shape-guard.py',
] as const
const LEGACY_SCRIPT_FILES = ['score-reminder.py'] as const

type ScriptFile = (typeof SCRIPT_FILES)[number]
type RecognizedScriptFile = ScriptFile | (typeof LEGACY_SCRIPT_FILES)[number]
type HookEvent =
  | 'PreToolUse'
  | 'SubagentStart'
  | 'PostToolUse'
  | 'Stop'
  | 'SessionStart'
  | 'PreCompact'
type HookCondition = string | { absoluteBottega: 'run start' | 'board ask' | 'board post' }
export type MachineHookRuntime = {
  executable: string
  scriptPath(file: ScriptFile): string
}
export type ProductHookDeclaration = {
  event: HookEvent
  matcher?: string
  if?: HookCondition
  script: ScriptFile
  timeout?: number
  boardEnvironment?: boolean
  option?: keyof NonNullable<OwnedSettings['options']>
}

export type SupersededProfileHook = {
  event: string
  matcher?: string
  script: RecognizedScriptFile
}

export type MachineProductHooksResult = {
  settings: OwnedSettings
  superseded: SupersededProfileHook[]
}

/** The task create and update tools of the other apps' MCP servers, their development servers included. */
const TASK_WRITE_TOOLS =
  '^mcp__((adanim|stopal)(-dev)?__task_(create|update)|(alephbeis|starship)(-dev)?__(create|update)-task-tool)$'

export const PRODUCT_HOOKS: readonly ProductHookDeclaration[] = [
  {
    event: 'PreToolUse',
    matcher: 'Agent|Task|Workflow',
    script: 'block-agent.py',
    option: 'subagentHooks',
  },
  { event: 'PreToolUse', matcher: 'Bash', script: 'no-attribution.py' },
  { event: 'PreToolUse', matcher: 'Bash', script: 'bun-cache-guard.py' },
  { event: 'PreToolUse', matcher: 'Bash', script: 'git-guard.py' },
  { event: 'PreToolUse', matcher: 'Bash', script: 'protect-main-checkout.py' },
  {
    event: 'PreToolUse',
    matcher: 'Write|Edit|NotebookEdit',
    script: 'protect-main-checkout.py',
  },
  {
    event: 'PreToolUse',
    matcher: 'Write|Edit|MultiEdit',
    script: 'board-head-guard.py',
  },
  {
    event: 'PreToolUse',
    matcher: 'Write|Edit|MultiEdit',
    script: 'test-substance-guard.py',
  },
  {
    event: 'PreToolUse',
    matcher: 'Write|Edit|MultiEdit',
    script: 'hub-import-guard.py',
  },
  {
    event: 'PreToolUse',
    matcher: TASK_WRITE_TOOLS,
    script: 'task-shape-guard.py',
  },
  {
    event: 'SubagentStart',
    matcher: '*',
    script: 'block-agent.py',
    option: 'subagentHooks',
  },
  {
    event: 'PostToolUse',
    matcher: 'Bash',
    if: `Bash(${PLATFORM_SLUG} run start:*)`,
    script: 'heartbeat-remind.py',
  },
  {
    event: 'PostToolUse',
    matcher: 'Bash',
    if: `Bash(./bin/${PLATFORM_SLUG} run start:*)`,
    script: 'heartbeat-remind.py',
  },
  {
    event: 'PostToolUse',
    matcher: 'Bash',
    if: { absoluteBottega: 'run start' },
    script: 'heartbeat-remind.py',
  },
  {
    event: 'PostToolUse',
    matcher: 'Bash',
    if: `Bash(${PLATFORM_SLUG} board ask:*)`,
    script: 'heartbeat-remind.py',
  },
  {
    event: 'PostToolUse',
    matcher: 'Bash',
    if: `Bash(./bin/${PLATFORM_SLUG} board ask:*)`,
    script: 'heartbeat-remind.py',
  },
  {
    event: 'PostToolUse',
    matcher: 'Bash',
    if: { absoluteBottega: 'board ask' },
    script: 'heartbeat-remind.py',
  },
  {
    event: 'PostToolUse',
    matcher: 'Bash',
    if: `Bash(${PLATFORM_SLUG} board post:*)`,
    script: 'heartbeat-remind.py',
  },
  {
    event: 'PostToolUse',
    matcher: 'Bash',
    if: `Bash(./bin/${PLATFORM_SLUG} board post:*)`,
    script: 'heartbeat-remind.py',
  },
  {
    event: 'PostToolUse',
    matcher: 'Bash',
    if: { absoluteBottega: 'board post' },
    script: 'heartbeat-remind.py',
  },
  {
    event: 'PostToolUse',
    matcher: '*',
    script: 'board-interrupt.py',
    timeout: Math.ceil(BOARD_PUSH_SLOW_TIMEOUT_SECONDS + 1),
    boardEnvironment: true,
  },
  {
    event: 'PostToolUse',
    matcher: 'Bash',
    script: 'context-review.py',
    timeout: CONTEXT_REVIEW_HOOK_TIMEOUT_SECONDS + 1,
    boardEnvironment: true,
  },
  { event: 'Stop', script: 'stop-summary.py', boardEnvironment: true },
  { event: 'Stop', script: 'heartbeat-guard.py' },
  {
    event: 'Stop',
    matcher: '*',
    script: 'board-ack-guard.py',
    timeout: Math.ceil(BOARD_PUSH_SLOW_TIMEOUT_SECONDS + 1),
    boardEnvironment: true,
  },
  { event: 'SessionStart', script: 'session-brief.py' },
  { event: 'SessionStart', script: 'session-start.py' },
  { event: 'SessionStart', script: 'workflow-cursor-reminder.py', boardEnvironment: true },
  { event: 'PreCompact', script: 'context-precompact.py' },
]

export function productHookDeclarations(
  options: OwnedSettings['options'],
): readonly ProductHookDeclaration[] {
  return PRODUCT_HOOKS.filter(
    (declaration) => declaration.option === undefined || subagentBlockingOn(options),
  )
}

export function productHookDeclarationsForSubagentChoice(
  choice: SubagentHooksChoice,
): readonly ProductHookDeclaration[] {
  return productHookDeclarations(subagentHooksOptions(choice))
}

export function commandNamesHookScript(command: string, file: string, assetRoot?: string): boolean {
  const needle = assetRoot
    ? join(assetRoot, 'orchestrator', 'hooks', file)
    : `orchestrator/hooks/${file}`
  let index = command.indexOf(needle)
  while (index >= 0) {
    const previous = command[index - 1]
    const next = command[index + needle.length]
    const startsToken =
      previous === undefined ||
      previous === "'" ||
      previous === '"' ||
      /\s/.test(previous) ||
      (!assetRoot && (previous === '/' || previous === '\\'))
    const endsToken = next === undefined || next === "'" || next === '"' || /\s/.test(next)
    if (startsToken && endsToken) return true
    index = command.indexOf(needle, index + 1)
  }
  return false
}

function resolvedCondition(value: HookCondition | undefined, executable: string) {
  if (typeof value === 'string' || value === undefined) return value
  return `Bash(${executable} ${value.absoluteBottega}:*)`
}

function productCommand(
  file: ScriptFile,
  databasePath: string,
  globalUse: 'on' | 'off',
  runtime: MachineHookRuntime,
  environment: string[] = [],
): string {
  return [
    ...environment,
    `BOTTEGA_BIN=${shellQuote(runtime.executable)}`,
    `BOTTEGA_ORCHESTRATOR_DB=${shellQuote(databasePath)}`,
    `BOTTEGA_GLOBAL_USE=${globalUse}`,
    'python3',
    shellQuote(runtime.scriptPath(file)),
  ].join(' ')
}

function boardCommand(
  file: ScriptFile,
  databasePath: string,
  globalUse: 'on' | 'off',
  runtime: MachineHookRuntime,
): string {
  return productCommand(file, databasePath, globalUse, runtime, [
    `BOARD_PUSH_REFRESH_SECONDS=${BOARD_PUSH_REFRESH_SECONDS}`,
    `BOARD_PUSH_REMIND_SECONDS=${BOARD_PUSH_REMIND_SECONDS}`,
    `BOARD_PUSH_RETRY_SECONDS=${BOARD_PUSH_RETRY_SECONDS}`,
    `BOARD_PRESENCE_REFRESH_SECONDS=${BOARD_PRESENCE_REFRESH_SECONDS}`,
    `BOARD_ACK_STOP_BLOCKS=${BOARD_ACK_STOP_BLOCKS}`,
    `BOARD_PUSH_SLOW_TIMEOUT_SECONDS=${BOARD_PUSH_SLOW_TIMEOUT_SECONDS}`,
    `BOTTEGA_BOARD_HOOK_STATE=${shellQuote(join(dirname(databasePath), 'board-hook-state'))}`,
    `CONTEXT_REVIEW_HOOK_TIMEOUT_SECONDS=${CONTEXT_REVIEW_HOOK_TIMEOUT_SECONDS}`,
    `CONTEXT_REVIEW_MIN_MS=${CONTEXT_REVIEW_MIN_MS}`,
  ])
}

function declaredHandler(
  declaration: ProductHookDeclaration,
  databasePath: string,
  globalUse: 'on' | 'off',
  runtime: MachineHookRuntime,
) {
  const hookCondition = resolvedCondition(declaration.if, runtime.executable)
  return {
    type: 'command',
    command: declaration.boardEnvironment
      ? boardCommand(declaration.script, databasePath, globalUse, runtime)
      : productCommand(declaration.script, databasePath, globalUse, runtime),
    ...(hookCondition === undefined ? {} : { if: hookCondition }),
    ...(declaration.timeout === undefined ? {} : { timeout: declaration.timeout }),
  }
}

function declaredGroups(
  options: OwnedSettings['options'],
  databasePath: string,
  globalUse: 'on' | 'off',
  runtime: MachineHookRuntime,
) {
  const groups = new Map<HookEvent, Array<Record<string, unknown>>>()
  for (const declaration of productHookDeclarations(options)) {
    const eventGroups = groups.get(declaration.event) ?? []
    const previous = eventGroups.at(-1)
    const previousMatcher = isPlainObject(previous) ? previous.matcher : undefined
    if (previous && previousMatcher === declaration.matcher && Array.isArray(previous.hooks)) {
      previous.hooks.push(declaredHandler(declaration, databasePath, globalUse, runtime))
    } else {
      eventGroups.push({
        ...(declaration.matcher === undefined ? {} : { matcher: declaration.matcher }),
        hooks: [declaredHandler(declaration, databasePath, globalUse, runtime)],
      })
    }
    groups.set(declaration.event, eventGroups)
  }
  return groups
}

function declaredScript(command: unknown): RecognizedScriptFile | undefined {
  if (typeof command !== 'string') return undefined
  return [...SCRIPT_FILES, ...LEGACY_SCRIPT_FILES].find((file) =>
    commandNamesHookScript(command, file),
  )
}

/** Replace profile copies of product hooks and append the canonical product declaration. */
export function withMachineProductHooks(
  settings: OwnedSettings,
  options: OwnedSettings['options'],
  databasePath: string,
  globalUse: 'on' | 'off',
  runtime: MachineHookRuntime,
): MachineProductHooksResult {
  const profileHooks = isPlainObject(settings.hooks) ? settings.hooks : {}
  const superseded: SupersededProfileHook[] = []
  const hooks = withoutSupersededProfileHooks(profileHooks, superseded)

  for (const [event, groups] of declaredGroups(options, databasePath, globalUse, runtime)) {
    const existing = Array.isArray(hooks[event]) ? hooks[event] : []
    hooks[event] = [...existing, ...groups]
  }
  return { settings: { ...settings, hooks }, superseded }
}

function withoutSupersededProfileHooks(
  profileHooks: Record<string, unknown>,
  superseded: SupersededProfileHook[],
): Record<string, unknown> {
  const hooks: Record<string, unknown> = {}

  for (const [event, value] of Object.entries(profileHooks)) {
    if (!Array.isArray(value)) {
      hooks[event] = value
      continue
    }
    const groups: unknown[] = []
    for (const group of value) {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
        groups.push(group)
        continue
      }
      const handlers = group.hooks.filter((handler) => {
        const script = isPlainObject(handler) ? declaredScript(handler.command) : undefined
        if (!script) return true
        superseded.push({
          event,
          ...(typeof group.matcher === 'string' ? { matcher: group.matcher } : {}),
          script,
        })
        return false
      })
      if (handlers.length > 0) groups.push({ ...group, hooks: handlers })
    }
    if (groups.length > 0) hooks[event] = groups
  }
  return hooks
}
