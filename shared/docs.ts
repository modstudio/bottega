/**
 * Operator document scopes and how each scope is addressed.
 *
 * The scope list is shared by the orchestrator schema and validation, hub's
 * tRPC boundary, and hub's Docs view. Keeping the subject kind beside it makes
 * the other half of a document address change with the scope instead of
 * drifting independently.
 */
export const DOC_SCOPES = [
  'project',
  'machine',
  'agent',
  'job',
  'global',
  'stack',
  'resume',
  'canon',
  'settings',
] as const
export type DocScope = (typeof DOC_SCOPES)[number]
export const DOC_AUDIENCES = ['technical', 'internal', 'customer'] as const
export type DocAudience = (typeof DOC_AUDIENCES)[number]
export type DocAudiences = [DocAudience, ...DocAudience[]]

/** Validate and order a document audience set at an input boundary. */
export function normalizeDocAudiences(input: readonly string[]): DocAudiences {
  if (input.length === 0) throw new Error('doc audiences must not be empty')
  const seen = new Set<string>()
  for (const audience of input) {
    if (!DOC_AUDIENCES.includes(audience as DocAudience)) {
      throw new Error(
        `unknown doc audience "${audience}"; valid audiences: ${DOC_AUDIENCES.join(', ')}`,
      )
    }
    if (seen.has(audience)) throw new Error(`duplicate doc audience "${audience}"`)
    seen.add(audience)
  }
  return DOC_AUDIENCES.filter((audience) => seen.has(audience)) as DocAudiences
}

/**
 * Audiences read from a hosted record that may still carry the retired `user`
 * value, which reads as `internal`. Writes never go through this.
 */
export function hostedDocAudiences(input: readonly string[]): DocAudiences {
  const tolerated = input.map((audience) => (audience === 'user' ? 'internal' : audience))
  return normalizeDocAudiences([...new Set(tolerated)])
}
export const DOC_STATUSES = ['draft', 'current', 'superseded', 'archived'] as const
export type DocStatus = (typeof DOC_STATUSES)[number]
export const DOC_KINDS = ['working', 'article'] as const
export type DocKind = (typeof DOC_KINDS)[number]
export const DOC_FORMS = ['feature', 'how-to', 'rule', 'model', 'overview', 'reference'] as const
export type DocForm = (typeof DOC_FORMS)[number]
export const DOC_WORD_LIMITS: Readonly<Partial<Record<DocForm, number>>> = {
  feature: 600,
  'how-to': 800,
  rule: 1_000,
  model: 1_500,
}

/** Stored-document shape findings that a universal override may pass. */
export const DOC_SHAPE_REFUSALS = {
  'doc/form-missing': 'doc.form-missing',
  'doc/word-limit': 'doc.word-limit',
} as const

/** Count the whitespace-separated tokens used to enforce document word limits. */
export function docWordCount(body: string): number {
  const trimmed = body.trim()
  return trimmed ? trimmed.split(/\s+/).length : 0
}
export type DocArticleSubject = { id: string; name: string }

/** Validate one repository-relative source path at an input boundary. */
export function normalizeDocSourceFiles(input: readonly string[]): string[] {
  const seen = new Set<string>()
  for (const path of input) {
    if (!path || path.startsWith('/') || path.split('/').includes('..')) {
      throw new Error(
        `invalid source file "${path}": use a non-empty repository-relative path with no .. segment`,
      )
    }
    if (seen.has(path)) throw new Error(`duplicate source file "${path}"`)
    seen.add(path)
  }
  return [...input]
}

/** Validate a repository commit recorded when an article was checked. */
export function normalizeDocCheckedAgainstCommit(input: string): string {
  if (!/^[0-9a-f]{40}$/.test(input)) {
    throw new Error(
      'invalid checked-against commit: use the full lowercase 40-character hexadecimal git commit id',
    )
  }
  return input
}
export const DOC_SUMMARY_MAX_LENGTH = 160
export type DocSummarySource = 'written' | 'derived'

/** Validate and normalize a written document summary at an input boundary. */
export function normalizeDocSummary(input: string): string | null {
  const summary = input.trim()
  if (!summary) return null
  if (/\r|\n/.test(summary)) {
    throw new Error('invalid summary: summary must be a single line')
  }
  if (summary.length > DOC_SUMMARY_MAX_LENGTH) {
    throw new Error(`invalid summary: summary must be at most ${DOC_SUMMARY_MAX_LENGTH} characters`)
  }
  return summary
}

/** Derive the short catalogue copy from the first prose paragraph in a markdown body. */
export function docSummary(body: string): string {
  const withoutFrontmatter = body.replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n|$)/, '')
  const lines = withoutFrontmatter.split(/\r?\n/)
  let inFence = false
  const paragraphs: string[] = []
  let current: string[] = []
  const finish = () => {
    if (current.length) paragraphs.push(current.join(' '))
    current = []
  }
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) {
      finish()
      inFence = !inFence
      continue
    }
    if (inFence || /^\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s)/.test(line)) {
      finish()
      continue
    }
    if (!line.trim()) {
      finish()
      continue
    }
    current.push(line.trim())
  }
  finish()
  const prose = paragraphs[0]
  if (!prose) return ''
  const plain = prose
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/[`*_~]/g, '')
    .replace(/\\([\\`*_{}[\]()#+.!>-])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  if (plain.length <= DOC_SUMMARY_MAX_LENGTH) return plain
  const cut = plain.slice(0, DOC_SUMMARY_MAX_LENGTH + 1)
  const boundary = cut.lastIndexOf(' ')
  return `${cut.slice(0, boundary > 0 ? boundary : DOC_SUMMARY_MAX_LENGTH).trimEnd()}…`
}

/** Use written catalogue copy when present, otherwise derive it from the opening paragraph. */
export function effectiveDocSummary(
  summary: string | null | undefined,
  body: string,
): { summary: string; summarySource: DocSummarySource } {
  const written = summary?.trim()
  return written
    ? { summary: written, summarySource: 'written' }
    : { summary: docSummary(body), summarySource: 'derived' }
}
type UnfiledDocScope = 'canon' | 'settings'
/** Canon and settings have their own writers, and context items are written through their holder. */
export const FILING_DOC_SCOPES = DOC_SCOPES.filter(
  (scope): scope is Exclude<DocScope, UnfiledDocScope> => scope !== 'canon' && scope !== 'settings',
) as [Exclude<DocScope, UnfiledDocScope>, ...Exclude<DocScope, UnfiledDocScope>[]]
export type FilingDocScope = (typeof FILING_DOC_SCOPES)[number]

export type DocSubjectKind = 'project' | 'stack' | 'agent' | 'job'

export const DOC_SCOPE_SUBJECT_KIND = {
  project: 'project',
  machine: null,
  agent: 'agent',
  job: 'job',
  global: null,
  stack: 'stack',
  resume: 'project',
  canon: 'project',
  settings: 'project',
} as const satisfies Record<DocScope, DocSubjectKind | null>

export function docScopeHasProjectSubject(scope: string): boolean {
  return DOC_SCOPE_SUBJECT_KIND[scope as DocScope] === 'project'
}

/** A scope whose subject kind is null belongs to no project rather than to any one project. */
export function docScopeIsProjectless(scope: string): boolean {
  return DOC_SCOPE_SUBJECT_KIND[scope as DocScope] === null
}

export function resolveDocSubject(
  scope: DocScope,
  explicit: string | undefined,
  fallback: string | null,
): string | null {
  const kind = DOC_SCOPE_SUBJECT_KIND[scope]
  if (kind === null) {
    if (explicit !== undefined) throw new Error(`${scope} docs take no subject; remove --subject`)
    return null
  }
  const subject = explicit ?? fallback
  if (!subject) throw new Error(`${scope} docs require --subject`)
  return subject
}

export const DOC_SCOPE_ALLOWS_OWNER = {
  project: false,
  machine: false,
  agent: false,
  job: false,
  global: false,
  stack: false,
  resume: false,
  canon: true,
  settings: true,
} as const satisfies Record<DocScope, boolean>
