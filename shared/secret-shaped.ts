// concern: secret-shaped
/** Detection and redaction of text that resembles credentials. */
import table from './secret-shaped-rules.json' with { type: 'json' }

type RuleKind = 'span' | 'pem' | 'jwt' | 'base64'
export type SecretRulePrecision = 'high' | 'generic'
type RuleDefinition = {
  name: string
  kind: RuleKind
  precision: SecretRulePrecision
  pattern: string
  ignoreCase: boolean
}
type RuleTable = {
  rules: RuleDefinition[]
  exemptEvidenceToken: { pattern: string; ignoreCase: boolean }
  base64MinBytes: number
}

const RULE_KINDS = new Set<RuleKind>(['span', 'pem', 'jwt', 'base64'])
const RULE_PRECISIONS = new Set<SecretRulePrecision>(['high', 'generic'])

function compiledPattern(pattern: unknown, field: string): string {
  if (typeof pattern !== 'string') throw new Error(`${field} must be a string`)
  try {
    new RegExp(pattern)
  } catch (error) {
    throw new Error(`${field} must compile: ${String(error)}`)
  }
  return pattern
}

/** Validates the file-read rules table before any redaction rule is built. */
export function validateSecretShapedRuleTable(parsed: unknown): RuleTable {
  if (typeof parsed !== 'object' || parsed === null)
    throw new Error('secret-shaped rule table must be an object')
  const candidate = parsed as Record<string, unknown>
  if (!Array.isArray(candidate.rules)) throw new Error('rules must be an array')
  const rules = candidate.rules.map((value, index): RuleDefinition => {
    if (typeof value !== 'object' || value === null)
      throw new Error(`rule ${index} must be an object`)
    const rule = value as Record<string, unknown>
    if (typeof rule.name !== 'string') throw new Error(`rule ${index} name must be a string`)
    if (typeof rule.kind !== 'string' || !RULE_KINDS.has(rule.kind as RuleKind))
      throw new Error(`rule ${index} kind must be one of span, pem, jwt, base64`)
    if (
      typeof rule.precision !== 'string' ||
      !RULE_PRECISIONS.has(rule.precision as SecretRulePrecision)
    )
      throw new Error(`rule ${index} precision must be one of high, generic`)
    const pattern = compiledPattern(rule.pattern, `rule ${index} pattern`)
    if (typeof rule.ignoreCase !== 'boolean')
      throw new Error(`rule ${index} ignoreCase must be a boolean`)
    return {
      name: rule.name,
      kind: rule.kind as RuleKind,
      precision: rule.precision as SecretRulePrecision,
      pattern,
      ignoreCase: rule.ignoreCase,
    }
  })
  if (typeof candidate.exemptEvidenceToken !== 'object' || candidate.exemptEvidenceToken === null)
    throw new Error('exemptEvidenceToken must be an object')
  const exemption = candidate.exemptEvidenceToken as Record<string, unknown>
  const pattern = compiledPattern(exemption.pattern, 'exemptEvidenceToken pattern')
  if (typeof exemption.ignoreCase !== 'boolean')
    throw new Error('exemptEvidenceToken ignoreCase must be a boolean')
  if (!Number.isInteger(candidate.base64MinBytes) || (candidate.base64MinBytes as number) < 0)
    throw new Error('base64MinBytes must be a non-negative integer')
  return {
    rules,
    exemptEvidenceToken: { pattern, ignoreCase: exemption.ignoreCase },
    base64MinBytes: candidate.base64MinBytes as number,
  }
}

const validatedTable = validateSecretShapedRuleTable(table)
const definitions = validatedTable.rules
const EXEMPT_EVIDENCE_TOKEN = new RegExp(
  validatedTable.exemptEvidenceToken.pattern,
  `g${validatedTable.exemptEvidenceToken.ignoreCase ? 'i' : ''}`,
)

function withheldMarker(rule: string): string {
  return `[withheld: ${rule}]`
}

export const WITHHELD_SECRET_SHAPED = withheldMarker('secret-shaped content')

type SecretSpan = { start: number; end: number }
type SecretRule = {
  name: string
  precision: SecretRulePrecision
  spans: (text: string) => SecretSpan[]
}

const regexSpans = (pattern: RegExp, text: string): SecretSpan[] =>
  [...text.matchAll(pattern)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }))

const filteredSpans = (
  pattern: RegExp,
  text: string,
  accepts: (candidate: string) => boolean,
): SecretSpan[] =>
  [...text.matchAll(pattern)]
    .filter((match) => accepts(match[0]))
    .map((match) => ({ start: match.index, end: match.index + match[0].length }))

const pemSpans = (pattern: RegExp, text: string): SecretSpan[] =>
  [...text.matchAll(pattern)].map((match) => {
    const endMarker = `-----END ${match[1]}-----`
    const endStart = text.indexOf(endMarker, match.index + match[0].length)
    return {
      start: match.index,
      end: endStart < 0 ? text.length : endStart + endMarker.length,
    }
  })

const RULES: readonly SecretRule[] = definitions.map((definition) => {
  const pattern = new RegExp(definition.pattern, `g${definition.ignoreCase ? 'i' : ''}`)
  if (definition.kind === 'pem')
    return {
      name: definition.name,
      precision: definition.precision,
      spans: (text) => pemSpans(pattern, text),
    }
  if (definition.kind === 'jwt')
    return {
      name: definition.name,
      precision: definition.precision,
      spans: (text) => filteredSpans(pattern, text, jwtHeaderIsObject),
    }
  if (definition.kind === 'base64')
    return {
      name: definition.name,
      precision: definition.precision,
      spans: (text) => filteredSpans(pattern, text, base64RunIsSecret),
    }
  if (definition.kind === 'span')
    return {
      name: definition.name,
      precision: definition.precision,
      spans: (text) => regexSpans(pattern, text),
    }
  throw new Error(`unsupported secret-shaped rule kind: ${definition.kind}`)
})

export function secretShapedRule(text: string): string | null {
  return secretShapedRules(text)[0] ?? null
}

function secretShapedRules(text: string): string[] {
  return RULES.filter((rule) => rule.spans(text).length > 0).map((rule) => rule.name)
}

export function containsSecretShaped(text: string): boolean {
  return secretShapedRule(text) !== null
}

function abbreviateKnownCommits(text: string, knownCommits: readonly string[]): string {
  return knownCommits.reduce(
    (current, commit) =>
      /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(commit)
        ? current.replaceAll(commit, commit.slice(0, 12))
        : current,
    text,
  )
}

function exemptEvidenceSpans(text: string): SecretSpan[] {
  return regexSpans(EXEMPT_EVIDENCE_TOKEN, text)
}

function sameSpan(left: SecretSpan, right: SecretSpan): boolean {
  return left.start === right.start && left.end === right.end
}

/** Abbreviates caller-known commits, then masks only credential-shaped spans. */
export function redactSecretShaped(
  text: string,
  options: {
    knownCommits?: readonly string[]
    exemptEvidenceTokens?: boolean
    precision?: SecretRulePrecision
  } = {},
): { text: string; rules: string[] } {
  const prepared = abbreviateKnownCommits(text, options.knownCommits ?? [])
  const exemptions = options.exemptEvidenceTokens ? exemptEvidenceSpans(prepared) : []
  const selectedRules = options.precision
    ? RULES.filter((rule) => rule.precision === options.precision)
    : RULES
  const ruleSpans = selectedRules.map((rule) => ({
    rule,
    spans: rule
      .spans(prepared)
      .filter((span) => !exemptions.some((exemption) => sameSpan(span, exemption))),
  }))
  const rules = ruleSpans.filter(({ spans }) => spans.length > 0).map(({ rule }) => rule.name)
  const spans = ruleSpans
    .flatMap(({ rule, spans }, ruleIndex) =>
      spans.map((span) => ({ ...span, rule: rule.name, ruleIndex })),
    )
    .sort((left, right) => left.start - right.start || left.ruleIndex - right.ruleIndex)
  const merged: typeof spans = []
  for (const span of spans) {
    const previous = merged.at(-1)
    if (previous && span.start < previous.end) previous.end = Math.max(previous.end, span.end)
    else merged.push({ ...span })
  }
  let cursor = 0
  let redacted = ''
  for (const span of merged) {
    redacted += `${prepared.slice(cursor, span.start)}${withheldMarker(span.rule)}`
    cursor = span.end
  }
  return { text: redacted + prepared.slice(cursor), rules }
}

export function secretShapedRulePrecision(name: string): SecretRulePrecision | null {
  return RULES.find((rule) => rule.name === name)?.precision ?? null
}

/** Keeps child-process detail out of prompts and logs when it resembles credentials. */
export function withholdSecretShapedDetail(text: string): string {
  const redacted = redactSecretShaped(text)
  if (redacted.rules.length > 0) return redacted.text
  return /\b(?:proxy-)?authorization\b/i.test(text)
    ? text.replace(/\b(?:proxy-)?authorization\b[^\r\n]*/gi, withheldMarker('authorization'))
    : text
}

function jwtHeaderIsObject(token: string): boolean {
  const dot = token.indexOf('.')
  if (dot < 1) return false
  try {
    const json = Buffer.from(token.slice(0, dot), 'base64url').toString('utf8')
    const parsed = JSON.parse(json) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
  } catch {
    return false
  }
}

function base64RunIsSecret(run: string): boolean {
  const bytes = decodedBase64Bytes(run)
  if (bytes === null || bytes < validatedTable.base64MinBytes) return false
  if (/[+=]/.test(run)) return true
  return /[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run)
}

function decodedBase64Bytes(text: string): number | null {
  const normalized = text.replaceAll('-', '+').replaceAll('_', '/')
  const padded = `${normalized}${'='.repeat((4 - (normalized.length % 4)) % 4)}`
  if (padded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(padded)) return null
  const buf = Buffer.from(padded, 'base64')
  if (buf.toString('base64').replace(/=+$/, '') !== padded.replace(/=+$/, '')) return null
  return buf.length
}

/** The refusal for authored text that looks like it carries a credential, or null when it does not. */
export function secretShapedRefusal(leadingWords: string, text: string): string | null {
  const rule = secretShapedRule(text)
  if (rule === null) return null
  const remedy =
    rule === 'hex-run'
      ? 'a 32+ hex run looks like a credential; if it is a commit hash, abbreviate it to 12 characters'
      : 'remove the credential and retry'
  return `${leadingWords} contains secret-shaped text (${rule}); ${remedy}`
}
