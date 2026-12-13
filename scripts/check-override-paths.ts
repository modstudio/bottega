#!/usr/bin/env bun
// Fails a second way to pass a refusal. The entry (`--override <code> --reason ...`) is the only
// override path; every other flag, option or MCP key shaped like one is a finding, and a passable
// refusal code built without a remedy argument is a finding. The count ratchets against
// scripts/quality/override-paths.json and may only shrink.
//
// Declared as NOT override-shaped, so never matched: plain `--force` (destructive confirmation),
// `--operator` and `--from-operator` (attribution). Override-shaped means a name matching
// OVERRIDE_SHAPE after an MCP snake_case key is turned into kebab-case.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'
import { PASSABLE_REFUSAL_CODES } from '../orchestrator/src/refusal-override/refusal-override-policy.ts'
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
/** Identifiers of removed client-supplied bypass strings; none may reappear outside the removed-flag registry. */
const REMOVED_BYPASS_IDENTIFIERS: ReadonlySet<string> = new Set(['forceInject'])

/** Files whose option names are not counted; each entry says why. A `.command('override')` is counted in every file but the override entry and the removed-verb stub. */
const ALLOWED_FILES: readonly string[] = [
  // hidden removed `--allow-duplicate`, declared only to refuse it and pass nothing
  'hub/src/task-cli.ts',
  // removed-flag refusals: declare the retired flag only to refuse it, passing nothing
  'orchestrator/src/commands/removed-run-flags.ts',
  'orchestrator/src/commands/removed-agent-flags.ts',
  // removed-flag refusals for doc set, machine migrate and project add|set: declare each retired flag only to refuse it
  'orchestrator/src/commands/removed-bypass-flags.ts',
]

type OverridePathFinding = { file: string; line: number; name: string }
type OverridePathFindings = {
  options: OverridePathFinding[]
  remedies: OverridePathFinding[]
}

function allowed(file: string): boolean {
  return ALLOWED_FILES.includes(file)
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
  return OVERRIDE_SHAPE.test(name) ? [{ file, line: lineOf(source, node), name }] : []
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

function optionFindings(file: string, text: string, skipNames: boolean): OverridePathFinding[] {
  const scoped = optionScope(file)
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const found: OverridePathFinding[] = []
  const visit = (node: ts.Node): void => {
    if (!skipNames && scoped && (ts.isCallExpression(node) || ts.isNewExpression(node))) {
      const option = declaredOption(node)
      const literal = node.arguments?.[0]
      if (option && literal) found.push(...nameFinding(file, source, literal, `--${option}`))
    }
    const key = skipNames ? null : mcpKeyCandidate(file, node)
    if (key) found.push(...nameFinding(file, source, node, `--${key.replaceAll('_', '-')}`))
    if (!skipNames && ts.isIdentifier(node) && REMOVED_BYPASS_IDENTIFIERS.has(node.text))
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

export function overridePathFindings(
  files: Readonly<Record<string, string>>,
  codes: ReadonlySet<string>,
): OverridePathFindings {
  const options: OverridePathFinding[] = []
  const remedies: OverridePathFinding[] = []
  for (const [file, text] of Object.entries(files)) {
    if (!productionPath(file)) continue
    options.push(...optionFindings(file, text, allowed(file)))
    remedies.push(...remedyFindings(file, text, codes))
  }
  return { options, remedies }
}

export function overridePathViolations(
  findings: OverridePathFindings,
  baseline: { count: number },
): string[] {
  const all = [...findings.options, ...findings.remedies]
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
  const total = findings.options.length + findings.remedies.length
  if (violations.length) {
    for (const finding of findings.options) console.error(describe('second override path', finding))
    for (const finding of findings.remedies)
      console.error(describe('passable code without remedy', finding))
    for (const violation of violations) console.error(violation)
    return false
  }
  console.log(`check-override-paths: ok (${total} second override paths at baseline)`)
  return true
}

if (import.meta.main && !check()) process.exit(1)
