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
const POLICY_FILE = 'orchestrator/src/refusal-override/refusal-override-policy.ts'
const OVERRIDE_COMMAND_FILE = 'orchestrator/src/commands/override.ts'
export const OVERRIDE_SHAPE = /override|bypass|allow-|force-/

/** Files whose option names are not counted: the entry, or a removed-flag refusal that passes nothing. A `.command('override')` is counted in every file but the override entry. */
const ALLOWED_FILES: readonly string[] = [
  'cli/override-flags.ts',
  'orchestrator/src/cli/program.ts',
  OVERRIDE_COMMAND_FILE,
  'orchestrator/src/commands/removed-run-flags.ts',
  'orchestrator/src/commands/removed-agent-flags.ts',
  'orchestrator/src/commands/pull-request.ts',
  'hub/src/task-cli.ts',
]
const ALLOWED_PREFIXES: readonly string[] = ['orchestrator/src/refusal-override/']

export type OverridePathFinding = { file: string; line: number; name: string }
export type OverridePathFindings = {
  options: OverridePathFinding[]
  remedies: OverridePathFinding[]
}

function allowed(file: string): boolean {
  return ALLOWED_FILES.includes(file) || ALLOWED_PREFIXES.some((prefix) => file.startsWith(prefix))
}

function stringLiteral(node: ts.Node | undefined): string | null {
  return node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    ? node.text
    : null
}

/** The option name a call declares, or null when the call declares no option. */
function declaredOption(node: ts.CallExpression | ts.NewExpression): string | null {
  const callee = node.expression
  const declares = ts.isNewExpression(node)
    ? ts.isIdentifier(callee) && callee.text === 'Option'
    : (ts.isPropertyAccessExpression(callee) && callee.name.text === 'option') ||
      (ts.isIdentifier(callee) && callee.text === 'o')
  const text = declares ? stringLiteral(node.arguments?.[0]) : null
  return text?.match(/^--([a-z0-9-]+)/)?.[1] ?? null
}

function propertyKey(node: ts.PropertyAssignment): string | null {
  const name = node.name
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : null
}

function mcpKeyCandidate(file: string, node: ts.Node): string | null {
  if (!file.startsWith('orchestrator/src/mcp/') || !ts.isPropertyAssignment(node)) return null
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
  if (!ts.isCallExpression(node) || file === OVERRIDE_COMMAND_FILE) return []
  const callee = node.expression
  const isCommand = ts.isPropertyAccessExpression(callee) && callee.name.text === 'command'
  return isCommand && stringLiteral(node.arguments[0])?.split(/\s/)[0] === 'override'
    ? [{ file, line: lineOf(source, node), name: 'command override' }]
    : []
}

function optionFindings(file: string, text: string, skipNames: boolean): OverridePathFinding[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const found: OverridePathFinding[] = []
  const visit = (node: ts.Node): void => {
    if (!skipNames && (ts.isCallExpression(node) || ts.isNewExpression(node))) {
      const option = declaredOption(node)
      if (option) found.push(...nameFinding(file, source, node, `--${option}`))
    }
    const key = skipNames ? null : mcpKeyCandidate(file, node)
    if (key) found.push(...nameFinding(file, source, node, `--${key.replaceAll('_', '-')}`))
    found.push(...overrideCommandFinding(file, source, node))
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

/** The non-hook passable codes, read from the policy file's literal list. */
function passableCodes(text: string): Set<string> {
  const source = ts.createSourceFile(POLICY_FILE, text, ts.ScriptTarget.Latest, true)
  const codes = new Set<string>()
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'NON_HOOK_PASSABLE_CODES' &&
      node.initializer
    ) {
      const list = ts.isAsExpression(node.initializer)
        ? node.initializer.expression
        : node.initializer
      if (ts.isArrayLiteralExpression(list))
        for (const element of list.elements) {
          const code = stringLiteral(element)
          if (code) codes.add(code)
        }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return codes
}

function remedyFindings(file: string, text: string, codes: ReadonlySet<string>) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const bindings = refusalBindings(file, source)
  const found: OverridePathFinding[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isRefusalCall(node.expression, bindings)) {
      const code = stringLiteral(node.arguments[0])
      if (code && codes.has(code) && node.arguments.length < 3)
        found.push({ file, line: lineOf(source, node), name: code })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

export function overridePathFindings(
  files: Readonly<Record<string, string>>,
): OverridePathFindings {
  const options: OverridePathFinding[] = []
  const remedies: OverridePathFinding[] = []
  const policy = files[POLICY_FILE]
  const codes = policy ? passableCodes(policy) : new Set<string>()
  for (const [file, text] of Object.entries(files)) {
    if (!productionPath(file)) continue
    options.push(...optionFindings(file, text, allowed(file)))
    if (codes.size) remedies.push(...remedyFindings(file, text, codes))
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
  const findings = overridePathFindings(files)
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
