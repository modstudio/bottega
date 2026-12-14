// concern: override vocabulary
/** The one definition of the override entry's words: the four flags, the flags that were removed and the text that spells the entry and grant forms. Plain data and pure renderers; knows no policy, command line or database, and imports nothing, so the passable code arrives as a plain string. */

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

/** The Commander declaration of one flag, such as `--override <code>`. */
export function overrideFlagDeclaration(flag: (typeof OVERRIDE_FLAGS)[number]): string {
  return `--${flag.name} ${flag.argument}`
}

/** A flag a verb once read to skip a refusal. Each stays declared, hidden, only so its use earns the refusal it names. */
export type RemovedOverrideFlag = {
  /** The verbs that read it, as typed after the binary name. */
  verbs: readonly string[]
  /** The Commander flag declaration. */
  flag: string
  /** The code of the refusal the flag used to skip, which the entry form now passes. */
  passes: string
  /** The code of the refusal its use earns. */
  refusalCode: string
  /** True when the refusal also shows a worked example of the entry form for the verb. */
  example?: true
}

const RUN_TURN_VERBS = ['run start', 'run continue', 'run retry'] as const

/** The one list of removed flags; the adapter in orchestrator/src/commands builds its hidden options and refusals from it. */
export const REMOVED_OVERRIDE_FLAGS: readonly RemovedOverrideFlag[] = [
  {
    verbs: RUN_TURN_VERBS,
    flag: '--override-unbound <reason>',
    passes: 'dispatch.unbound-run',
    refusalCode: 'run.override-unbound-removed',
    example: true,
  },
  {
    verbs: RUN_TURN_VERBS,
    flag: '--from-operator',
    passes: 'dispatch.unbound-run',
    refusalCode: 'run.override-unbound-removed',
    example: true,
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
  },
]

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
export function shellWord(value: string): string {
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
