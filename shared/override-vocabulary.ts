// concern: override vocabulary
/** The one definition of the override entry's words: the four flags, the flags that were removed and the text that spells the entry and grant forms. Plain data, pure renderers and the one reading of the leading flags; knows no policy, command line or database, and imports nothing, so the passable code arrives as a plain string. */

/** The four flags the binary reads before a verb; the command line declares them and every form below names them. */
export const OVERRIDE_FLAGS = [
  {
    name: 'override',
    argument: '<code>',
    description: 'pass one coded refusal once; needs --reason',
  },
  {
    name: 'reason',
    argument: '<text>',
    description: 'why the refusal named by --override does not apply',
  },
  {
    name: 'ruling',
    argument: '<question-id>',
    description: 'the question the user answered to confirm --override',
  },
  {
    name: 'disposition',
    argument: '<how>',
    description:
      'how an agent bypass is judged: false-positive, disproportionate or accepted (default)',
  },
] as const

/** The name of one override flag, such as `override`; the one type every shape that holds the flags' values derives from. */
export type OverrideFlagName = (typeof OVERRIDE_FLAGS)[number]['name']

/** One override flag typed before a verb: the word that named it and its value, absent when the words end first. */
export type LeadingOverrideFlag = {
  flag: OverrideFlagName
  name: string
  value: string | undefined
}

/**
 * Reads the override flags at the front of `words`, as `--flag value` or `--flag=value`, up to the
 * first other word. `length` counts the words of the flags that have their value.
 */
export function readLeadingOverrideFlags(words: readonly string[]): {
  given: LeadingOverrideFlag[]
  length: number
} {
  const given: LeadingOverrideFlag[] = []
  let length = 0
  while (length < words.length) {
    const token = words[length]!
    const equals = token.indexOf('=')
    const name = equals === -1 ? token : token.slice(0, equals)
    const flag = OVERRIDE_FLAGS.find((candidate) => name === `--${candidate.name}`)?.name
    if (!flag) break
    const value = equals === -1 ? words[length + 1] : token.slice(equals + 1)
    given.push({ flag, name, value })
    if (value === undefined) break
    length += equals === -1 ? 2 : 1
  }
  return { given, length }
}

/** The Commander declaration of one flag, such as `--override <code>`. */
export function overrideFlagDeclaration(flag: (typeof OVERRIDE_FLAGS)[number]): string {
  return `--${flag.name} ${flag.argument}`
}

/** The refusal codes a removed flag can earn; the adapters name each as a literal so the refusal-code check sees it. */
export type RemovedRefusalCode =
  | 'run.override-unbound-removed'
  | 'doc.force-inject-removed'
  | 'database.force-in-flight-removed'
  | 'project.allow-incomplete-removed'
  | 'agent.allow-capacity-loss-removed'
  | 'pull-request.create-flag-removed'
  | 'task.allow-duplicate-removed'

/** A flag a verb once read to skip a refusal. Each stays declared, hidden, only so its use earns the refusal it names. */
export type RemovedOverrideFlag = {
  /** The verbs that read it, as typed after the binary name. */
  verbs: readonly string[]
  /** The Commander flag declaration. */
  flag: string
  /** The code of the refusal the flag used to skip, which the entry form now passes. */
  passes: string
  /** The code of the refusal its use earns. */
  refusalCode: RemovedRefusalCode
  /** Shows a worked example of the entry form for the verb: with a required `--ruling` ('ruling') or without one ('plain'). */
  example?: 'ruling' | 'plain'
}

const RUN_TURN_VERBS = ['run start', 'run continue', 'run retry'] as const

/** The one list of removed flags; the adapter in orchestrator/src/commands builds its hidden options and refusals from it. */
export const REMOVED_OVERRIDE_FLAGS: readonly RemovedOverrideFlag[] = [
  {
    verbs: RUN_TURN_VERBS,
    flag: '--override-unbound <reason>',
    passes: 'dispatch.unbound-run',
    refusalCode: 'run.override-unbound-removed',
    example: 'ruling',
  },
  {
    verbs: RUN_TURN_VERBS,
    flag: '--from-operator',
    passes: 'dispatch.unbound-run',
    refusalCode: 'run.override-unbound-removed',
    example: 'ruling',
  },
  {
    verbs: ['doc set'],
    flag: '--force-inject <value>',
    passes: 'doc.oversized-inject',
    refusalCode: 'doc.force-inject-removed',
  },
  {
    verbs: ['machine migrate'],
    flag: '--force-in-flight <reason>',
    passes: 'database.runs-in-flight',
    refusalCode: 'database.force-in-flight-removed',
  },
  {
    verbs: ['machine migrate'],
    flag: '--from-operator',
    passes: 'database.runs-in-flight',
    refusalCode: 'database.force-in-flight-removed',
  },
  {
    verbs: ['project add', 'project set'],
    flag: '--allow-incomplete',
    passes: 'project.incomplete-declaration',
    refusalCode: 'project.allow-incomplete-removed',
  },
  {
    verbs: ['agent set'],
    flag: '--allow-capacity-loss',
    passes: 'agent.capacity-loss',
    refusalCode: 'agent.allow-capacity-loss-removed',
  },
  {
    verbs: ['pr create'],
    flag: '--override-triage <reason>',
    passes: 'pull-request.triage-incomplete',
    refusalCode: 'pull-request.create-flag-removed',
  },
  {
    verbs: ['pr create'],
    flag: '--ceiling-ruling <reason>',
    passes: 'pull-request.triage-incomplete',
    refusalCode: 'pull-request.create-flag-removed',
  },
  {
    verbs: ['pr create'],
    flag: '--from-operator',
    passes: 'pull-request.triage-incomplete',
    refusalCode: 'pull-request.create-flag-removed',
  },
  {
    verbs: ['task new'],
    flag: '--allow-duplicate [reason]',
    passes: 'task.possible-duplicate',
    refusalCode: 'task.allow-duplicate-removed',
    example: 'plain',
  },
]

/** The refusal a removed flag earns: its condition and its remedy text; the caller names the code as a literal. */
export type RemovedFlagRefusal = { condition: string; remedy: string }

/** Renders the refusal for the removed flags of one verb a caller used. `remedy` is the entry-form remedy for the code those flags passed, from the caller's own pass; the first row decides the code and the worked example. */
export function renderRemovedFlagRefusal(input: {
  bin: string
  verb: string
  used: readonly RemovedOverrideFlag[]
  remedy: string
}): RemovedFlagRefusal {
  const first = input.used[0]
  if (!first) throw new Error('a removed-flag refusal needs at least one used flag')
  const names = input.used.map((row) => row.flag.split(' ')[0]).join(' and ')
  const condition = `refusing ${names} on ${input.verb}: ${input.used.length === 1 ? 'it was removed and passes' : 'they were removed and pass'} nothing`
  if (!first.example) return { condition, remedy: input.remedy }
  const example = renderOverrideEntry({
    bin: input.bin,
    code: first.passes,
    ruling: first.example === 'ruling' ? 'required' : undefined,
    followedBy: `${input.verb} ...`,
  })
  return { condition, remedy: `${input.remedy}; for example ${example}` }
}

/** The reason placeholder a refusal's own remedy and a grant carry. */
export const REMEDY_REASON = '<why the refusal does not apply>'

/** What an entry form names; everything absent is left out. */
export type OverrideEntryShape = {
  /** The command name the entry is typed after; absent for a form that names the flags alone. */
  bin?: string
  /** The code to pass, or a placeholder such as `<code>`. */
  code: string
  /** The reason argument; defaults to `<why>`. */
  reason?: string
  /** Whether `--ruling <question id>` is shown, as optional (bracketed) or required. */
  ruling?: 'optional' | 'required'
  /** Shows the optional `--disposition` flag. */
  disposition?: 'optional'
  /** What follows the flags: the verb to pass, a phrase such as `before the command`, or nothing. */
  followedBy?: string
}

/** The one spelling of the entry form: the flags typed before a verb. */
export function renderOverrideEntry(shape: OverrideEntryShape): string {
  const parts = [
    ...(shape.bin ? [shape.bin] : []),
    `--override ${shape.code}`,
    `--reason ${shape.reason ?? '<why>'}`,
  ]
  if (shape.ruling === 'required') parts.push('--ruling <question id>')
  if (shape.ruling === 'optional') parts.push('[--ruling <question id>]')
  if (shape.disposition) parts.push('[--disposition <false-positive|disproportionate>]')
  if (shape.followedBy) parts.push(shape.followedBy)
  return parts.join(' ')
}

/** The entry form as the words of an argv, for a caller that runs the binary rather than printing the form. */
export function renderOverrideEntryArgv(code: string, reason: string): string[] {
  return ['--override', code, '--reason', reason]
}

const PLACEHOLDER = /^<[a-z ]+>$/

/** One POSIX shell word for a value, so a pasted form keeps spaces, quotes and metacharacters inside the subject id; a `<placeholder>` stays bare. */
function shellWord(value: string): string {
  return PLACEHOLDER.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`
}

/** The one command that records a pass of `code` on a subject through the override entry; the subject id is shell-quoted. */
export function renderGrantForm(input: {
  bin: string
  code: string
  subjectKind: string
  subjectId: string
}): string {
  const entry = renderOverrideEntry({
    bin: input.bin,
    code: input.code,
    reason: REMEDY_REASON,
    followedBy: 'override grant',
  })
  return `${entry} --code ${input.code} --subject-kind ${input.subjectKind} --subject-id ${shellWord(input.subjectId)}`
}

/** The remedy text a passable refusal carries: the entry form, how the user and a disposition are named, and, given the subject the refusal names, the grant form for a caller with no command line. */
export function renderOverrideRemedy(input: {
  bin: string
  code: string
  subject?: { kind: string; id: string }
}): string {
  const argvForm = `rerun with ${renderOverrideEntry({ bin: input.bin, code: input.code, reason: REMEDY_REASON, followedBy: 'before the command' })}; add --ruling <question id> when the user confirmed it, or --disposition <false-positive|disproportionate> when the refusal is wrong or out of proportion`
  if (!input.subject) return argvForm
  const grant = renderGrantForm({
    bin: input.bin,
    code: input.code,
    subjectKind: input.subject.kind,
    subjectId: input.subject.id,
  })
  return `${argvForm}; for a caller with no command line, run ${grant}, then retry the call`
}
