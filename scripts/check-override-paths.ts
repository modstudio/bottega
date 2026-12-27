#!/usr/bin/env bun
// Fails a second way to pass a refusal. The entry (`--override <code> --reason ...`) is the only
// override path; every other flag, option or MCP key shaped like one is a finding, and a passable
// refusal code built without a remedy argument is a finding. The count ratchets against
// scripts/quality/override-paths.json and may only shrink.
//
// Declared as NOT override-shaped, so never matched: plain `--force` (destructive confirmation),
// `--operator`, `--from-operator` and `--for-override` (attribution). Override-shaped means a name matching
// OVERRIDE_SHAPE after an MCP snake_case key is turned into kebab-case.
//
// The vocabulary in shared/override-vocabulary.ts is the one definition of the flags, the removed
// flags and the entry form. Outside it, a literal spelling the entry form (`--override <code>
// --reason ...`), a literal equal to a live flag declaration, a removed flag name as a literal,
// and an array listing two or more live or removed flag names are findings too.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'
import { PASSABLE_REFUSAL_CODES } from '../orchestrator/src/refusal-override/refusal-override-policy.ts'
import {
  OVERRIDE_FLAGS,
  overrideFlagDeclaration,
  REMOVED_OVERRIDE_FLAGS,
} from '../shared/override-vocabulary.ts'
import { ratchetDecision } from '../shared/ratchet.ts'
import {
  isRefusalCall,
  lineOf,
  productionPath,
  refusalBindings,
  refusalSourceFiles,
} from './check-refusal-remedy.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const BASELINE_PATH = resolve(ROOT, 'scripts/quality/override-paths.json')
const BASELINE_FILE = 'scripts/quality/override-paths.json'
const OVERRIDE_COMMAND_FILES: readonly string[] = [
  'orchestrator/src/commands/override.ts',
  // the removed `pr override` verb: a hidden stub that refuses and names the entry form
  'orchestrator/src/commands/removed-pr-commands.ts',
]
const OVERRIDE_SHAPE = /override|bypass|allow-|force-/
/** `--for-override` (MCP `for_override`) records which code a user's ruling was given for; it passes nothing, so it is attribution, not an override path. */
const BINDING_NAMES: ReadonlySet<string> = new Set(['for-override', 'for_override'])
/** Identifiers of removed client-supplied bypass strings; none may reappear outside the removed-flag registry. */
const REMOVED_BYPASS_IDENTIFIERS: ReadonlySet<string> = new Set(['forceInject'])

/** The one file that defines the override flags, the removed flags and the entry form; the form checks skip it. */
const VOCABULARY_FILE = 'shared/override-vocabulary.ts'
/** `--from-operator` stays a live attribution flag on other verbs, so only its row in the table names it. */
const ATTRIBUTION_FLAGS: ReadonlySet<string> = new Set(['--from-operator'])
/** A literal that spells the entry form: the override flag, a code or placeholder (a dot, an angle bracket or a template expression), then the reason flag. */
const ENTRY_FORM = /--override\s+\S*[.<\0]\S*\s+--reason/
const LIVE_DECLARATIONS: ReadonlySet<string> = new Set(
  OVERRIDE_FLAGS.filter((flag) => flag.name !== 'reason').map(overrideFlagDeclaration),
)
const LIVE_NAMES: ReadonlySet<string> = new Set(OVERRIDE_FLAGS.map((flag) => `--${flag.name}`))
const REMOVED_NAMES: ReadonlySet<string> = new Set(
  REMOVED_OVERRIDE_FLAGS.map((row) => row.flag.split(' ')[0]!).filter(
    (name) => !ATTRIBUTION_FLAGS.has(name),
  ),
)
/** Every form finding needs one of these flag names in the text, so a file without any is not parsed again. */
const MENTIONS_A_FLAG = new RegExp(
  `--(?:${[...LIVE_NAMES, ...REMOVED_NAMES].map((name) => name.slice(2)).join('|')})`,
)
const REMOVED_NAME = new RegExp(
  `(?:^|[\\s'"\`])(?:${[...REMOVED_NAMES].map((name) => name.replaceAll('-', '\\-')).join('|')})(?=$|[\\s=,;.)'"\`<])`,
)

type OverridePathFinding = { file: string; line: number; name: string }
type OverridePathFindings = {
  options: OverridePathFinding[]
  remedies: OverridePathFinding[]
  forms: OverridePathFinding[]
  admissions: OverridePathFinding[]
}

/** The one module that runs the admission sequence; the bare admission decision is called nowhere else, so a verb cannot skip the triage pass the sequence carries. */
const ADMISSION_MODULE = 'orchestrator/src/pull-request/pr-admission.ts'
const ADMISSION_READERS: ReadonlySet<string> = new Set([
  ADMISSION_MODULE,
  'orchestrator/src/workflow/workflow-stage-exit-ports.ts',
])
const ADMISSION_DECISION = 'admissionDecision'

/** A call of the bare admission decision outside the admission module: a second path that decides admission without the triage pass. */
function admissionFindings(file: string, text: string): OverridePathFinding[] {
  if (ADMISSION_READERS.has(file) || !text.includes(ADMISSION_DECISION)) return []
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const found: OverridePathFinding[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : null
      if (name === ADMISSION_DECISION)
        found.push({ file, line: lineOf(source, node), name: `${ADMISSION_DECISION}(` })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

function stringLiteral(node: ts.Node | undefined): string | null {
  return node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    ? node.text
    : null
}

const OPTION_SCOPE_PREFIXES = ['orchestrator/src/commands/', 'cli/']
const OPTION_LITERAL = /^(?:-[A-Za-z], )?--([a-z][a-z-]*)/
const MCP_KEY_FILES = ['orchestrator/src/mcp/', 'orchestrator/src/ask/', 'hub/src/mcp.ts']

function optionScope(file: string): boolean {
  return (
    OPTION_SCOPE_PREFIXES.some((prefix) => file.startsWith(prefix)) ||
    (file.startsWith('orchestrator/src/') && file.endsWith('-commands.ts')) ||
    /^hub\/src\/[^/]+-cli\.ts$/.test(file)
  )
}

/** The long option name a call defines through its first string-literal argument, or null. */
function declaredOption(node: ts.CallExpression | ts.NewExpression): string | null {
  const text = stringLiteral(node.arguments?.[0])
  return text?.match(OPTION_LITERAL)?.[1] ?? null
}

function propertyKey(node: ts.PropertyAssignment): string | null {
  const name = node.name
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : null
}

function mcpKeyCandidate(file: string, node: ts.Node): string | null {
  if (!MCP_KEY_FILES.some((prefix) => file.startsWith(prefix)) || !ts.isPropertyAssignment(node))
    return null
  const key = propertyKey(node)
  return key && /^z\s*\./.test(node.initializer.getText()) ? key : null
}

function nameFinding(
  file: string,
  source: ts.SourceFile,
  node: ts.Node,
  name: string,
): OverridePathFinding[] {
  return OVERRIDE_SHAPE.test(name) && !BINDING_NAMES.has(name.replace(/^--/, ''))
    ? [{ file, line: lineOf(source, node), name }]
    : []
}

function overrideCommandFinding(
  file: string,
  source: ts.SourceFile,
  node: ts.Node,
): OverridePathFinding[] {
  if (!ts.isCallExpression(node) || OVERRIDE_COMMAND_FILES.includes(file)) return []
  const callee = node.expression
  const isCommand = ts.isPropertyAccessExpression(callee) && callee.name.text === 'command'
  return isCommand && stringLiteral(node.arguments[0])?.split(/\s/)[0] === 'override'
    ? [{ file, line: lineOf(source, node), name: 'command override' }]
    : []
}

function optionFindings(file: string, text: string): OverridePathFinding[] {
  const scoped = optionScope(file)
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const found: OverridePathFinding[] = []
  const visit = (node: ts.Node): void => {
    if (scoped && (ts.isCallExpression(node) || ts.isNewExpression(node))) {
      const option = declaredOption(node)
      const literal = node.arguments?.[0]
      if (option && literal) found.push(...nameFinding(file, source, literal, `--${option}`))
    }
    const key = mcpKeyCandidate(file, node)
    if (key) found.push(...nameFinding(file, source, node, `--${key.replaceAll('_', '-')}`))
    if (ts.isIdentifier(node) && REMOVED_BYPASS_IDENTIFIERS.has(node.text))
      found.push({ file, line: lineOf(source, node), name: node.text })
    found.push(...overrideCommandFinding(file, source, node))
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

/** A remedy argument that carries the override form: `overrideRemedy(` or the hub pass port's `.remedy(`. */
function namesOverrideRemedy(remedy: ts.Expression | undefined): boolean {
  const text = remedy?.getText() ?? ''
  return text.includes('overrideRemedy(') || text.includes('.remedy(')
}

function remedyFindings(file: string, text: string, codes: ReadonlySet<string>) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const bindings = refusalBindings(file, source)
  const found: OverridePathFinding[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isRefusalCall(node.expression, bindings)) {
      const code = stringLiteral(node.arguments[0])
      if (code && codes.has(code) && !namesOverrideRemedy(node.arguments[2]))
        found.push({ file, line: lineOf(source, node), name: code })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

/** The text a literal spells; a template's expressions stand as a NUL so a form split across them still reads in order. */
function literalText(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isTemplateExpression(node))
    return node.head.text + node.templateSpans.map((span) => `\0${span.literal.text}`).join('')
  return null
}

function listedNames(node: ts.ArrayLiteralExpression, names: ReadonlySet<string>): number {
  const found = new Set<string>()
  for (const element of node.elements) {
    const text = ts.isStringLiteral(element) ? element.text.split(' ')[0]! : null
    if (text && names.has(text)) found.add(text)
  }
  return found.size
}

/** A literal that spells the entry form, a live flag declaration or a removed flag, and an array listing two of either kind of name, outside the vocabulary. */
function formFindings(file: string, text: string): OverridePathFinding[] {
  if (!MENTIONS_A_FLAG.test(text)) return []
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const found: OverridePathFinding[] = []
  const add = (node: ts.Node, name: string): number =>
    found.push({ file, line: lineOf(source, node), name })
  const visit = (node: ts.Node): void => {
    const spelled = literalText(node)
    if (spelled !== null) {
      if (ENTRY_FORM.test(spelled)) add(node, 'entry form literal')
      else if (LIVE_DECLARATIONS.has(spelled)) add(node, 'live flag declaration')
      else if (REMOVED_NAME.test(spelled)) add(node, 'removed flag name')
    }
    if (ts.isArrayLiteralExpression(node)) {
      if (listedNames(node, LIVE_NAMES) >= 2) add(node, 'second list of override flags')
      if (listedNames(node, REMOVED_NAMES) >= 2) add(node, 'second list of removed flags')
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

export function overridePathFindings(
  files: Readonly<Record<string, string>>,
  codes: ReadonlySet<string>,
): OverridePathFindings {
  const options: OverridePathFinding[] = []
  const remedies: OverridePathFinding[] = []
  const forms: OverridePathFinding[] = []
  const admissions: OverridePathFinding[] = []
  for (const [file, text] of Object.entries(files)) {
    if (!productionPath(file)) continue
    admissions.push(...admissionFindings(file, text))
    options.push(...optionFindings(file, text))
    remedies.push(...remedyFindings(file, text, codes))
    if (file !== VOCABULARY_FILE) forms.push(...formFindings(file, text))
  }
  return { options, remedies, forms, admissions }
}

export function overridePathViolations(
  findings: OverridePathFindings,
  baseline: { count: number },
): string[] {
  const all = [...findings.options, ...findings.remedies, ...findings.forms, ...findings.admissions]
  const count = all.length
  const measured = (measure: number) => [
    {
      file: BASELINE_FILE,
      line: 0,
      rule: 'override-path-count',
      message: 'second override paths',
      measure,
    },
  ]
  const rise = ratchetDecision({
    base: measured(baseline.count),
    head: measured(count),
    change: { renames: new Map(), addedLines: new Map() },
  })
  const shrink =
    count < baseline.count
      ? [
          `override path baseline may only shrink; lower count in ${BASELINE_FILE} from ${baseline.count} to ${count}`,
        ]
      : []
  return [
    ...rise.map(
      () =>
        `override path count rose from ${baseline.count} to ${count}; the baseline may only fall`,
    ),
    ...shrink,
  ]
}

function describe(kind: string, finding: OverridePathFinding): string {
  return `${finding.file}:${finding.line} ${finding.name} (${kind})`
}

function check(): boolean {
  const files = Object.fromEntries(
    refusalSourceFiles().map((path) => [path, readFileSync(resolve(ROOT, path), 'utf8')]),
  )
  const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as { count: number }
  const findings = overridePathFindings(
    files,
    new Set<string>(PASSABLE_REFUSAL_CODES.filter((code) => !code.startsWith('hook.'))),
  )
  // Hook codes carry the grant entry form (hookGrantCommand), which scripts/check-hook-refusals.ts checks.
  const violations = overridePathViolations(findings, baseline)
  const total =
    findings.options.length +
    findings.remedies.length +
    findings.forms.length +
    findings.admissions.length
  if (violations.length) {
    for (const finding of findings.options) console.error(describe('second override path', finding))
    for (const finding of findings.remedies)
      console.error(describe('passable code without remedy', finding))
    for (const finding of findings.forms)
      console.error(
        describe('override vocabulary spelled outside shared/override-vocabulary.ts', finding),
      )
    for (const finding of findings.admissions)
      console.error(describe('admission decided outside pr-admission.ts', finding))
    for (const violation of violations) console.error(violation)
    return false
  }
  console.log(`check-override-paths: ok (${total} second override paths at baseline)`)
  return true
}

if (import.meta.main && !check()) process.exit(1)
