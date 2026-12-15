// concern: doc-lint
/** Pure lint rules for stored documents. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  DOC_KINDS,
  DOC_STATUSES,
  DOC_WORD_LIMITS,
  type DocForm,
  type DocKind,
  type DocScope,
  type DocStatus,
  docWordCount,
} from '../../../shared/docs.ts'
import { lintProse, type ProseFinding } from '../../../shared/prose/prose-lint.ts'
import { type CanonLintInput, lintCanonReferences } from '../canon/canon-lint.ts'
export type DocLintFinding = {
  rule: string
  level: DocLintLevel
  line: number
  message: string
  remedy: string
  wordLimit?: number
  wordCount?: number
}

export type LintableDoc = {
  scope: DocScope | string
  subject: string | null
  slug: string
  body: string
  kind: DocKind
  status: DocStatus
  form?: DocForm | null
  summary?: string | null
  referenceProjects?: DocReferenceProject[]
}

type DocShapeRule = 'doc/form-missing' | 'doc/word-limit'

const DOC_SHAPE_REFUSALS = {
  'doc/form-missing': {
    code: 'doc.form-missing',
    condition: () => 'project article has no form',
  },
  'doc/word-limit': {
    code: 'doc.word-limit',
    condition: (doc: LintableDoc, finding: DocLintFinding) =>
      `${doc.form} form limit is ${finding.wordLimit} words, but the body has ${finding.wordCount} words`,
  },
} as const satisfies Readonly<
  Record<
    DocShapeRule,
    {
      code: 'doc.form-missing' | 'doc.word-limit'
      condition: (doc: LintableDoc, finding: DocLintFinding) => string
    }
  >
>

export function isDocShapeRule(rule: string): rule is DocShapeRule {
  return Object.hasOwn(DOC_SHAPE_REFUSALS, rule)
}

/** Select and render the passable shape refusal when no other error was introduced. */
export function docShapeRefusal(
  doc: LintableDoc,
  introduced: DocLintFinding[],
): { code: 'doc.form-missing' | 'doc.word-limit'; condition: string } | null {
  if (introduced.some(({ level, rule }) => level === 'error' && !isDocShapeRule(rule))) {
    return null
  }
  const finding = introduced.find(({ rule }) => isDocShapeRule(rule))
  if (!finding || !isDocShapeRule(finding.rule)) return null
  const shape = DOC_SHAPE_REFUSALS[finding.rule]
  const address = `${doc.scope}/${doc.subject ?? '_'}/${doc.slug}`
  return {
    code: shape.code,
    condition: `refusing doc ${address}: ${shape.condition(doc, finding)}`,
  }
}

export type DocLintSummary = {
  kind: DocKind
  status: DocStatus
  documents: number
  errors: number
  staleReferenceErrors: number
  unverifiableReferenceErrors: number
}

export type SummarizedLintDoc = Pick<LintableDoc, 'kind' | 'status'> & {
  findings: DocLintFinding[]
}

type DocLintRule = 'history' | 'issue' | 'numeral' | 'date'
type DocLintLevel = 'error' | 'warning'
export type DocLintProfile = {
  rules: Readonly<Partial<Record<DocLintRule, DocLintLevel>>>
  ambiguousHistory: DocLintLevel
  taskKey: DocLintLevel
}

/** Selects prose rules and their levels without store or environment access. */
export function docLintProfile(kind: DocKind): DocLintProfile {
  return {
    rules: {
      history: 'error',
      issue: 'error',
      ...(kind === 'working' ? { numeral: 'warning' as const } : {}),
      date: 'error',
    },
    ambiguousHistory: 'warning',
    taskKey: kind === 'article' ? 'warning' : 'error',
  }
}

export type DocReferenceProject = {
  name: string
  stack: string | null
  checkout: CanonLintInput | null
  unavailable?: string
}

export function docHasRepositoryReferences(body: string): boolean {
  return /`[^`\n]+`|\[[^\]]*\]\([^)]*\)|\b(?:bun|npm) run [a-z]/.test(body)
}

const DESIGN_HEADINGS = [
  '## What it is',
  '## Why this design',
  '## Build or buy',
  '## How it is measured',
] as const
const PROVISIONAL_HEADING = '## Provisional'

export const STALE_REFERENCE_RULES: ReadonlySet<string> = new Set([
  'doc/reference-path',
  'doc/reference-symbol',
  'doc/reference-heading',
  'doc/reference-code',
  'doc/reference-script',
  'doc/line-anchor',
])

function referenceRemedy(rule: string): string {
  if (rule === 'doc/reference-unverifiable')
    return 'restore the registered project checkout or correct its registered path'
  if (rule === 'doc/reference-path')
    return 'cite a tracked repository path or remove the stale citation'
  if (rule === 'doc/reference-symbol') return 'cite an identifier declared by the referenced path'
  if (rule === 'doc/reference-heading')
    return 'cite a heading present in the referenced Markdown file'
  if (rule === 'doc/line-anchor') return 'replace the line anchor with a stable identifier'
  if (rule === 'doc/reference-code')
    return 'cite an identifier that occurs in tracked production source'
  return 'name a package script defined on the repository tree'
}

function mergedReferenceInput(inputs: CanonLintInput[]): CanonLintInput {
  const texts = new Map<string, string>()
  for (const input of inputs) {
    for (const source of [...input.sourceTexts, ...input.files]) {
      const previous = texts.get(source.path)
      texts.set(source.path, previous === undefined ? source.text : `${previous}\n${source.text}`)
    }
  }
  return {
    files: [],
    trackedPaths: [...new Set(inputs.flatMap(({ trackedPaths }) => trackedPaths))],
    packageScripts: [...new Set(inputs.flatMap(({ packageScripts }) => packageScripts))],
    sourceTexts: [...texts].map(([path, text]) => ({ path, text })),
  }
}

function referenceTargets(doc: LintableDoc): DocReferenceProject[] {
  if (!doc.referenceProjects) return []
  if (doc.scope === 'project') {
    return doc.referenceProjects.filter(({ name }) => name === doc.subject)
  }
  if (doc.scope === 'stack') {
    return doc.referenceProjects.filter(({ stack }) => stack === doc.subject)
  }
  return doc.referenceProjects
}

function referenceFindings(doc: LintableDoc): DocLintFinding[] {
  const targets = referenceTargets(doc)
  if (doc.scope === 'stack' && targets.length === 0) {
    return [
      {
        rule: 'doc/reference-unverifiable',
        level: 'error',
        line: 1,
        message: `no available registered project checkout for stack ${doc.subject}`,
        remedy: 'register or restore a project checkout for the named stack',
      },
    ]
  }
  const unavailable = targets.filter(({ checkout }) => checkout === null)
  const findings: DocLintFinding[] = unavailable.map(({ name, unavailable: detail }) => ({
    rule: 'doc/reference-unverifiable',
    level: 'error',
    line: 1,
    message: detail
      ? `registered project ${name} checkout could not be inspected: ${detail}`
      : `registered project ${name} checkout is missing`,
    remedy: referenceRemedy('doc/reference-unverifiable'),
  }))
  const available = targets.flatMap(({ checkout }) => (checkout ? [checkout] : []))
  if (!available.length) return findings
  return [
    ...findings,
    ...lintCanonReferences(
      { path: `doc/${doc.scope}/${doc.subject ?? '_'}/${doc.slug}.md`, text: doc.body },
      mergedReferenceInput(available),
    ).map((finding) => {
      const rule = finding.rule.replace(/^canon\//, 'doc/')
      return {
        rule,
        level: 'error' as const,
        line: finding.line,
        message: finding.message,
        remedy: referenceRemedy(rule),
      }
    }),
  ]
}

function designHeadingFindings(body: string): DocLintFinding[] {
  const lines = body.split(/\r?\n/)
  const positions = DESIGN_HEADINGS.map((heading) =>
    lines.findIndex((line) => line.trimEnd() === heading),
  )
  const provisional = lines.findIndex((line) => line.trimEnd() === PROVISIONAL_HEADING)
  const missing = DESIGN_HEADINGS.filter((_, index) => positions[index] === -1)
  if (missing.length) {
    return [
      {
        rule: 'doc/design-headings',
        level: 'error',
        line: 1,
        message: `missing ${missing.join(', ')}`,
        remedy:
          'add the required design headings in order: What it is, Why this design, Build or buy, optional Provisional, How it is measured',
      },
    ]
  }
  const ordered = positions.every(
    (position, index) => index === 0 || position > positions[index - 1]!,
  )
  const provisionalOrdered =
    provisional === -1 || (provisional > positions[2]! && provisional < positions[3]!)
  if (ordered && provisionalOrdered) return []
  return [
    {
      rule: 'doc/design-headings',
      level: 'error',
      line: 1,
      message: 'design record headings are out of order',
      remedy:
        'order the headings as What it is, Why this design, Build or buy, optional Provisional, How it is measured',
    },
  ]
}

function proseFindingLevel(finding: ProseFinding, profile: DocLintProfile): DocLintLevel {
  if (finding.rule === 'history' && finding.historyCertainty === 'ambiguous') {
    return profile.ambiguousHistory
  }
  if (finding.rule === 'issue' && finding.issueKind === 'task-key') return profile.taskKey
  return profile.rules[finding.rule]!
}

export function lintDoc(doc: LintableDoc): DocLintFinding[] {
  if (doc.status === 'archived' || doc.status === 'superseded') return []
  const formMissingFindings: DocLintFinding[] =
    doc.scope === 'project' && doc.kind === 'article' && !doc.form
      ? [
          {
            line: 1,
            rule: 'doc/form-missing',
            level: 'error',
            message: 'project article has no form',
            remedy: 'set the article form',
          },
        ]
      : []
  const wordLimit = doc.form ? DOC_WORD_LIMITS[doc.form] : undefined
  const wordLimitFindings: DocLintFinding[] =
    wordLimit !== undefined && docWordCount(doc.body) > wordLimit
      ? [
          {
            line: 1,
            rule: 'doc/word-limit',
            level: 'error',
            message: 'document body exceeds its form word limit',
            remedy: 'shorten the body to fit its form word limit',
            wordLimit,
            wordCount: docWordCount(doc.body),
          },
        ]
      : []
  const shapeFindings = [...formMissingFindings, ...wordLimitFindings]
  const articleSummaryFindings: DocLintFinding[] =
    doc.kind === 'article' && !doc.summary
      ? [
          {
            line: 1,
            rule: 'doc/article-summary',
            level: 'warning',
            message: 'article has no written summary',
            remedy: `set one with ${PLATFORM_SLUG} doc set <slug> --summary`,
          },
        ]
      : []
  if (doc.scope === 'resume' || doc.scope === 'canon' || doc.scope === 'settings') {
    return [...shapeFindings, ...articleSummaryFindings]
  }
  const profile = docLintProfile(doc.kind)
  const findings = lintProse(doc.body)
    .filter((finding) => profile.rules[finding.rule] !== undefined)
    .map((finding) => ({
      rule: `doc/${finding.rule}`,
      level: proseFindingLevel(finding, profile),
      line: finding.line,
      message: finding.message,
      remedy: finding.remedy,
    }))
  if (doc.referenceProjects) findings.push(...referenceFindings(doc))
  if (doc.slug.startsWith('design-')) findings.push(...designHeadingFindings(doc.body))
  findings.push(...shapeFindings, ...articleSummaryFindings)
  return findings.sort(
    (a, b) => a.rule.localeCompare(b.rule) || a.line - b.line || a.message.localeCompare(b.message),
  )
}

/** Counts the live drift class while retaining finished-document populations. */
export function summarizeDocLint(docs: SummarizedLintDoc[]): DocLintSummary[] {
  return DOC_KINDS.flatMap((kind) =>
    DOC_STATUSES.map((status) => {
      const matching = docs.filter((doc) => doc.kind === kind && doc.status === status)
      const errors = matching.flatMap(({ findings }) =>
        findings.filter(({ level }) => level === 'error'),
      )
      return {
        kind,
        status,
        documents: matching.length,
        errors: errors.length,
        staleReferenceErrors: errors.filter(({ rule }) => STALE_REFERENCE_RULES.has(rule)).length,
        unverifiableReferenceErrors: errors.filter(
          ({ rule }) => rule === 'doc/reference-unverifiable',
        ).length,
      }
    }),
  )
}

/** A doc update may keep legacy findings, but may not add another rule/level/message tuple. */
export function introducedDocFindings(
  baseline: DocLintFinding[],
  findings: DocLintFinding[],
): DocLintFinding[] {
  const remaining = new Map<string, number>()
  const key = (finding: DocLintFinding) =>
    JSON.stringify([finding.rule, finding.level, finding.message])
  for (const finding of baseline) {
    const fingerprint = key(finding)
    remaining.set(fingerprint, (remaining.get(fingerprint) ?? 0) + 1)
  }
  return findings.filter((finding) => {
    const fingerprint = key(finding)
    const count = remaining.get(fingerprint) ?? 0
    if (count === 0) return true
    remaining.set(fingerprint, count - 1)
    return false
  })
}

/** Applies the word-limit growth ratchet after the stable finding-tuple comparison. */
export function introducedDocUpdateFindings(
  baseline: DocLintFinding[],
  findings: DocLintFinding[],
  currentBody: string,
  nextBody: string,
): DocLintFinding[] {
  const introduced = introducedDocFindings(baseline, findings)
  const wordLimitFinding = findings.find(({ rule }) => rule === 'doc/word-limit')
  if (
    wordLimitFinding &&
    !introduced.includes(wordLimitFinding) &&
    docWordCount(nextBody) > docWordCount(currentBody)
  ) {
    introduced.push(wordLimitFinding)
  }
  return introduced
}

export function docLintRefusal(
  doc: Pick<LintableDoc, 'scope' | 'subject' | 'slug' | 'kind'>,
  findings: DocLintFinding[],
): string | null {
  const errors = findings.filter(({ level }) => level === 'error')
  if (!errors.length) return null
  const address = `${doc.scope}/${doc.subject ?? '_'}/${doc.slug}`
  const kindCanClear = errors.every(({ rule }) =>
    ['doc/article-heading', 'doc/article-summary', 'doc/article-structure'].includes(rule),
  )
  const referenceRemedy = errors.some(({ rule }) => rule === 'doc/line-anchor')
    ? '; cite a tracked identifier instead of file:line'
    : ''
  return (
    `refusing doc ${address} with ${doc.kind} profile:\n` +
    errors
      .map(
        (finding) =>
          `- ${finding.rule} line ${finding.line}: ${finding.message}\n  remedy: ${finding.remedy}`,
      )
      .join('\n') +
    `\nclear with ${PLATFORM_SLUG} doc set ${doc.slug} --scope ${doc.scope}${doc.subject === null ? '' : ` --subject ${doc.subject}`} --kind ${doc.kind} and a corrected body${referenceRemedy}` +
    (doc.kind === 'article' || !kindCanClear
      ? ''
      : `, or use --kind article when this is a product article`)
  )
}
