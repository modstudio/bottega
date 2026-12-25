// concern: workflows
/** Validates the dispatch a step prescribes and the obligations it declares on it. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { orchDoValueOptionNames } from '../commands/do-options.ts'
import { JOBS } from '../jobs/jobs.ts'
import { isMcpMode } from '../mcp/mcp-mode.ts'
import { admitsDeclaredValue, type TolerateUnknownValue } from './workflow-declared-values.ts'

const PLATFORM_INVOCATION = `(?:${PLATFORM_SLUG}|\\S*\\/bin\\/${PLATFORM_SLUG})`

function* backtickedCommands(body: string): Generator<string> {
  for (const match of body.matchAll(/`([^`\n]+)`/g)) yield match[1]!.trim()
}

export function validateDispatchPrompts(item: Record<string, unknown>, errors: string[]): void {
  if (typeof item.body !== 'string') return
  const slug = String(item.slug ?? '')
  for (const command of backtickedCommands(item.body)) {
    if (
      !new RegExp(
        `^(?:(?:orch|\\S*\\/bin\\/orch)\\s+do|${PLATFORM_INVOCATION}\\s+run\\s+start)\\s+\\S+`,
      ).test(command)
    )
      continue
    if (!dispatchHasPromptOrFile(command))
      errors.push(
        `step "${slug}" dispatch "${command}" must include --file or a double-quoted argument`,
      )
  }
}

function prescribedJob(command: string): string | undefined {
  return command.match(
    new RegExp(`^${PLATFORM_INVOCATION}\\s+(?:run\\s+start|workflow\\s+dispatch)\\s+(\\S+)`),
  )?.[1]
}

export function validatePrescribedJobs(item: Record<string, unknown>, errors: string[]): void {
  if (typeof item.body !== 'string') return
  const slug = String(item.slug ?? ''),
    declared = new Set(Array.isArray(item.jobs) ? item.jobs.map(String) : [])
  for (const command of backtickedCommands(item.body)) {
    const job = prescribedJob(command)
    if (job && !declared.has(job))
      errors.push(
        `step "${slug}" prescribes job "${job}" but does not declare it in jobs; add "${job}" to the step's jobs`,
      )
  }
}

export function validateDispatchObligations(
  item: Record<string, unknown>,
  errors: string[],
  tolerate?: TolerateUnknownValue,
): void {
  const slug = String(item.slug ?? '')
  const admitted =
    item.dispatch === undefined || admitsDeclaredValue('dispatch', item.dispatch, tolerate)
  if (!admitted) errors.push(`step "${slug}" dispatch must be "required"`)
  validateDispatchWaivers(item, slug, errors, tolerate)
  validateJudgedJobs(item, slug, errors, tolerate)
  validateWritingJobDispatch(item, slug, errors)
}

function validateDispatchWaivers(
  item: Record<string, unknown>,
  slug: string,
  errors: string[],
  tolerate?: TolerateUnknownValue,
): void {
  if (item.dispatchWaivedBy === undefined) return
  // An undeclared dispatch value an import keeps cannot be judged against its waivers.
  const unknownDispatch = tolerate && typeof item.dispatch === 'string' && item.dispatch !== ''
  if (item.dispatch !== 'required' && !unknownDispatch)
    errors.push(`step "${slug}" dispatchWaivedBy requires dispatch: required`)
  if (!Array.isArray(item.dispatchWaivedBy)) {
    errors.push(`step "${slug}" dispatchWaivedBy must be an array of dispatch waiver facts`)
    return
  }
  for (const fact of item.dispatchWaivedBy) {
    if (!admitsDeclaredValue('dispatchWaivedBy', fact, tolerate))
      errors.push(`step "${slug}" dispatchWaivedBy names unknown fact "${String(fact)}"`)
  }
}

function validateJudgedJobs(
  item: Record<string, unknown>,
  slug: string,
  errors: string[],
  tolerate?: TolerateUnknownValue,
): void {
  if (item.judges !== undefined) {
    if (!Array.isArray(item.judges)) errors.push(`step "${slug}" judges must be an array`)
    else
      for (const entry of item.judges)
        if (!admitsDeclaredValue('judges', entry, tolerate))
          errors.push(`step "${slug}" judges unknown job "${String(entry)}"`)
  }
}

function validateWritingJobDispatch(
  item: Record<string, unknown>,
  slug: string,
  errors: string[],
): void {
  if (item.dispatch !== undefined || !Array.isArray(item.jobs)) return
  for (const job of item.jobs as string[]) {
    if (JOBS[job]?.needs.writesRepo)
      errors.push(
        `step "${slug}" declares repository-writing job "${job}" without dispatch; add "dispatch: required" to the step`,
      )
  }
}

type ShellToken = { value: string; quoted: boolean }

function shellTokens(command: string): ShellToken[] {
  const tokens: ShellToken[] = []
  let value = '',
    quote: '"' | "'" | null = null,
    quoted = false,
    escaped = false
  const push = () => {
    if (value || quoted) tokens.push({ value, quoted })
    value = ''
    quoted = false
  }
  for (const character of command) {
    if (escaped) {
      value += character
      escaped = false
    } else if (character === '\\' && quote !== "'") escaped = true
    else if (quote) {
      if (character === quote) quote = null
      else value += character
    } else if (character === '"' || character === "'") {
      quote = character
      quoted = true
    } else if (/\s/.test(character)) push()
    else value += character
  }
  if (escaped) value += '\\'
  push()
  return tokens
}

function dispatchHasPromptOrFile(command: string): boolean {
  const tokens = shellTokens(command)
  let file = ''
  for (let index = 3; index < tokens.length; index++) {
    const token = tokens[index]!
    const option = consumeDispatchOption(tokens, index)
    if (option) {
      index = option.next
      if (option.file !== null) file = option.file
      continue
    }
    if (token.quoted && token.value.trim()) return true
  }
  return Boolean(file.trim())
}

function consumeDispatchOption(
  tokens: ShellToken[],
  index: number,
): { next: number; file: string | null } | null {
  const token = tokens[index]!
  if (!token.value.startsWith('--')) return null
  const [flag, inline] = token.value.slice(2).split('=', 2),
    valueKind = orchDoValueOptionNames.get(flag!)
  if (!valueKind) return { next: index, file: null }
  const following = tokens[index + 1],
    consumesFollowing =
      inline === undefined &&
      following !== undefined &&
      (valueKind === 'required' ||
        (!following.value.startsWith('--') && (flag !== 'mcp' || isMcpMode(following.value)))),
    optionValue = inline ?? (consumesFollowing ? following?.value : undefined)
  return {
    next: consumesFollowing ? index + 1 : index,
    file: flag === 'file' ? (optionValue ?? '') : null,
  }
}
