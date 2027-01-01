// concern: commit shape
/** The one shape of commit messages and pull request text: limits, rules, refusals, the writing guide and how `gh` output reads as pull request text. Pure; imports only the refusal form, so it bundles into one file another project runs. */
import { type Refusal, refusal, renderRefusal } from './refusal.ts'

const SUBJECT_MAX = 63
export const COMMIT_BODY_MAX = 1000
const PULL_REQUEST_BODY_MAX = 2000
const CHANGE_POINTS_MAX = 5

const REQUIRED_HEADINGS = ['Why', 'What changed', 'Checks']
const OPTIONAL_HEADING = 'After release'
const EXEMPT_SUBJECT_PREFIXES = ['Merge ', 'Revert "', 'fixup! ', 'squash! ', 'amend! ']
/** A keyless run's generated checkpoint, which has no task key to carry. */
const CHECKPOINT_SUBJECT = /^checkpoint run [0-9a-f-]+ #\d+$/
const BASE_BRANCHES = ['main', 'master']
const RELEASE_HEAD_BRANCHES = ['develop', ...BASE_BRANCHES]
const SUBJECT_KEY = /^[A-Z][A-Z0-9]*-\d+ /
const SCISSORS = '# ------------------------ >8 ------------------------'
const LIST_ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])(?:\s|$)/
const THEMATIC_BREAK = /^\s*([-*_])(?:\s*\1){2,}\s*$/
const FENCE = /^ {0,3}(?:```|~~~)/
const LEVEL_TWO_HEADING = /^ {0,3}##(?:[ \t]+(.*?))?[ \t]*$/
const CODE_FILE_NAME = /\.(?:ts|tsx|js|mjs|php|py|json|sh|md|yml|yaml|toml|sql|vue|css|swift|kt)$/

export type ShapeCode =
  | 'commit.subject-shape'
  | 'commit.body-shape'
  | 'pull-request.title-shape'
  | 'pull-request.body-shape'

export type ShapeViolation = { code: ShapeCode; rule: string; fix: string }

const count = (value: number): string => value.toLocaleString('en-US')

/** A commit message file as Git will record it: without comment lines and the scissors tail. */
export function commitMessageText(message: string): string {
  const lines: string[] = []
  for (const line of message.split(/\r?\n/)) {
    if (line === SCISSORS) break
    if (!line.startsWith('#')) lines.push(line)
  }
  return lines.join('\n').trim()
}

function isExemptSubject(subject: string): boolean {
  return (
    CHECKPOINT_SUBJECT.test(subject) ||
    EXEMPT_SUBJECT_PREFIXES.some((prefix) => subject.startsWith(prefix))
  )
}

function isExemptAuthor(author: string | null | undefined): boolean {
  return author?.endsWith('[bot]') ?? false
}

export function isReleasePullRequest(head: string, base: string): boolean {
  return RELEASE_HEAD_BRANCHES.includes(head) && BASE_BRANCHES.includes(base) && head !== base
}

function subjectProblems(subject: string): string[] {
  const line = subject.trimEnd()
  return [
    ...(line.includes('\n') ? ['is more than one line'] : []),
    ...(SUBJECT_KEY.test(line) ? [] : ['does not start with its task key, such as `KEY-123 `']),
    ...(line.length > SUBJECT_MAX
      ? [`is ${count(line.length)} characters, over ${count(SUBJECT_MAX)}`]
      : []),
    ...(line.endsWith('.') ? ['ends in a period'] : []),
  ]
}

function commitBodyProblems(lines: readonly string[]): string[] {
  const [first, ...rest] = lines
  if (first === undefined) return []
  const body = [first, ...rest].join('\n').trim()
  if (!body) return []
  return [
    ...(first.trim() ? ['is not separated from the subject by a blank line'] : []),
    ...(body.length > COMMIT_BODY_MAX
      ? [`is ${count(body.length)} characters, over ${count(COMMIT_BODY_MAX)}`]
      : []),
  ]
}

const violation = (
  code: ShapeCode,
  field: string,
  problems: readonly string[],
  fix: string,
): ShapeViolation[] =>
  problems.length ? [{ code, rule: `the ${field} ${problems.join('; ')}`, fix }] : []

const subjectFix = `rewrite it as one line, \`KEY-123 what changed\`, at most ${count(SUBJECT_MAX)} characters with no period at the end`

/** Every rule a commit message breaks; `message` carries no Git comment lines. */
export function commitShapeViolations(message: string, author?: string | null): ShapeViolation[] {
  const [subject = '', ...rest] = message.replace(/\r\n?/g, '\n').trimEnd().split('\n')
  if (isExemptSubject(subject) || isExemptAuthor(author)) return []
  return [
    ...violation('commit.subject-shape', 'commit subject', subjectProblems(subject), subjectFix),
    ...violation(
      'commit.body-shape',
      'commit body',
      commitBodyProblems(rest),
      `leave one blank line after the subject and keep the body within ${count(COMMIT_BODY_MAX)} characters: say why, not what the diff lists`,
    ),
  ]
}

type Section = { heading: string; lines: { text: string; fenced: boolean }[] }

function levelTwoSections(body: string): Section[] {
  const sections: Section[] = []
  let fenced = false
  for (const text of body.split('\n')) {
    const heading = fenced ? null : LEVEL_TWO_HEADING.exec(text)
    if (heading) {
      sections.push({ heading: heading[1] ?? '', lines: [] })
      continue
    }
    const fence = FENCE.test(text)
    sections.at(-1)?.lines.push({ text, fenced: fenced || fence })
    if (fence) fenced = !fenced
  }
  return sections
}

function headingProblems(sections: readonly Section[]): string[] {
  const names = sections.map((section) => section.heading)
  const allowed = [...REQUIRED_HEADINGS, OPTIONAL_HEADING]
  const missing = REQUIRED_HEADINGS.filter((name) => !names.includes(name))
  const unknown = names.filter((name) => !allowed.includes(name))
  const known = names.filter((name) => allowed.includes(name))
  const ordered = allowed.filter((name) => known.includes(name))
  const empty = sections.filter(
    (section) =>
      REQUIRED_HEADINGS.includes(section.heading) &&
      !section.lines.some((line) => line.text.trim() && !line.text.startsWith('Class guard:')),
  )
  return [
    ...missing.map((name) => `is missing \`## ${name}\``),
    ...unknown.map((name) => `has the heading \`## ${name}\`, which is not one of its sections`),
    ...(known.join('\n') === ordered.join('\n')
      ? []
      : [`does not keep the section order ${allowed.join(', ')}, each once`]),
    ...empty.map((section) => `has nothing under \`## ${section.heading}\``),
  ]
}

function isFilePath(token: string): boolean {
  if (token.includes('://') || token.startsWith('www.')) return false
  const parts = token.split('/')
  if (parts.length > 2) return parts.some((part) => /[a-z]/i.test(part))
  return CODE_FILE_NAME.test(token) && (token.includes('/') || /^\.?[a-z]/.test(token))
}

function filePaths(text: string): string[] {
  return text
    .split(/[\s`()[\]<>{}"'|,;=]+/)
    .map((token) => token.replace(/^[*_]+|[.:!?*_]+$/g, '').replace(/(?::\d+)+$/, ''))
    .filter(isFilePath)
}

function changeProblems(sections: readonly Section[]): string[] {
  const lines = sections
    .filter((section) => section.heading === 'What changed')
    .flatMap((section) => section.lines)
    .filter((line) => !line.text.startsWith('Class guard:'))
  const points = lines.filter(
    (line) => !line.fenced && LIST_ITEM.test(line.text) && !THEMATIC_BREAK.test(line.text),
  ).length
  const paths = [...new Set(lines.flatMap((line) => filePaths(line.text)))]
  return [
    ...(points > CHANGE_POINTS_MAX
      ? [`has ${points} points under \`## What changed\`, over ${CHANGE_POINTS_MAX}`]
      : []),
    ...(paths.length ? [`names file paths under \`## What changed\`: ${paths.join(', ')}`] : []),
  ]
}

function pullRequestBodyProblems(raw: string): string[] {
  const body = raw.replace(/\r\n?/g, '\n').trim()
  const sections = levelTwoSections(body)
  return [
    ...(body.length > PULL_REQUEST_BODY_MAX
      ? [`is ${count(body.length)} characters, over ${count(PULL_REQUEST_BODY_MAX)}`]
      : []),
    ...headingProblems(sections),
    ...changeProblems(sections),
  ]
}

export type PullRequestText = {
  title: string
  body: string
  head: string
  base: string
  author?: string | null
}

/** A pull request as `gh pr view --json title,body,headRefName,baseRefName,author` returns it. */
export type ViewedPullRequest = {
  title: string
  body: string
  headRefName: string
  baseRefName: string
  author: { login: string; is_bot?: boolean }
}

/** `gh` names a bot `app/<name>` and flags it, where Git and the API name it `<name>[bot]`. */
export function viewedPullRequestText(viewed: ViewedPullRequest): PullRequestText {
  return {
    title: viewed.title,
    body: viewed.body,
    head: viewed.headRefName,
    base: viewed.baseRefName,
    author: viewed.author.is_bot ? `${viewed.author.login}[bot]` : viewed.author.login,
  }
}

/** Every rule a pull request's title and body break; an exempt title exempts the whole text. */
export function pullRequestShapeViolations(text: PullRequestText): ShapeViolation[] {
  if (
    isExemptSubject(text.title) ||
    isExemptAuthor(text.author) ||
    isReleasePullRequest(text.head, text.base)
  ) {
    return []
  }
  return [
    ...violation(
      'pull-request.title-shape',
      'pull request title',
      subjectProblems(text.title),
      subjectFix,
    ),
    ...violation(
      'pull-request.body-shape',
      'pull request body',
      pullRequestBodyProblems(text.body),
      `write ## ${REQUIRED_HEADINGS.join(', ## ')} (then ## ${OPTIONAL_HEADING} if needed) within ${count(PULL_REQUEST_BODY_MAX)} characters, with at most ${CHANGE_POINTS_MAX} high-level points and no file paths under What changed`,
    ),
  ]
}

/** The guide a writer reads before writing a commit or pull request, built from the limits above. */
export function commitWritingGuide(): string {
  return [
    'Writing a commit or pull request',
    `Commit subject and pull request title (max ${count(SUBJECT_MAX)}): one line, \`KEY-123 \` then the change, no period.`,
    `Commit body (optional, max ${count(COMMIT_BODY_MAX)}): a blank line after the subject, then why.`,
    `Pull request body (max ${count(PULL_REQUEST_BODY_MAX)}), these sections in this order:`,
    '  ## Why            the problem or need (required)',
    `  ## What changed   at most ${CHANGE_POINTS_MAX} high-level points, no file paths; Git already lists the files (required)`,
    '  ## Checks         what was run and what it showed (required)',
    `  ## ${OPTIONAL_HEADING}  what to do or watch once released`,
  ].join('\n')
}

/** A caller's way past a code; the remedy is always an edit, restated inline so the remedy checks read it. */
export type ShapePass = { remedy(code: ShapeCode): { kind: 'edit'; text: string } }

const overrideRemedy = (text: string) => ({ kind: 'edit' as const, text })

function shapeRefusal(found: ShapeViolation, subject: string, pass?: ShapePass): Refusal {
  const condition = `refusing ${subject}: ${found.rule}`
  const fix = { kind: 'edit' as const, text: found.fix }
  const withPass = (passing: ReturnType<ShapePass['remedy']> | undefined) =>
    passing ? [fix, overrideRemedy(passing.text)] : [fix]
  switch (found.code) {
    case 'commit.subject-shape':
      return refusal(
        'commit.subject-shape',
        condition,
        withPass(pass?.remedy('commit.subject-shape')),
      )
    case 'commit.body-shape':
      return refusal('commit.body-shape', condition, withPass(pass?.remedy('commit.body-shape')))
    case 'pull-request.title-shape':
      return refusal(
        'pull-request.title-shape',
        condition,
        withPass(pass?.remedy('pull-request.title-shape')),
      )
    case 'pull-request.body-shape':
      return refusal(
        'pull-request.body-shape',
        condition,
        withPass(pass?.remedy('pull-request.body-shape')),
      )
  }
}

/** The refusals as printed, each naming its fix and the caller's way past it if it has one, the last carrying the guide. Empty when nothing is refused. */
export function renderShapeRefusals(
  refused: readonly { violation: ShapeViolation; subject: string }[],
  pass?: ShapePass,
): string {
  const rendered = refused.map(({ violation: found, subject }) =>
    renderRefusal(shapeRefusal(found, subject, pass)),
  )
  return rendered.length ? `${rendered.join('\n')}\n\n${commitWritingGuide()}` : ''
}
