#!/usr/bin/env bun
// A refusal is built with `refusal(code, condition, remedy)`, which carries a code and a remedy the
// other refusal checks can see. `new Error('refusing ...')` is the same refusal with neither, so no
// check sees it. The message counts as a refusal when it says "refusing" as a word anywhere in its
// literal and template text. This counts every such site in production source and ratchets the count down to
// zero: a rise fails, and so does a fall nobody recorded in the baseline.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'
import { lineOf, productionPath, refusalSourceFiles } from './check-refusal-remedy.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const BASELINE_PATH = resolve(ROOT, 'scripts/quality/hand-built-refusals.json')
const REFUSING = /\brefusing\b/

export type HandBuiltRefusalBaseline = { count: number }
export type HandBuiltRefusal = { file: string; line: number }

function messageText(node: ts.Expression | undefined): string {
  if (!node) return ''
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isTemplateExpression(node))
    return node.head.text + node.templateSpans.map((span) => span.literal.text).join(' ')
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
    return `${messageText(node.left)} ${messageText(node.right)}`
  if (ts.isParenthesizedExpression(node)) return messageText(node.expression)
  if (ts.isConditionalExpression(node))
    return `${messageText(node.whenTrue)} ${messageText(node.whenFalse)}`
  return ''
}

export function handBuiltRefusals(files: Readonly<Record<string, string>>): HandBuiltRefusal[] {
  const found: HandBuiltRefusal[] = []
  for (const [file, text] of Object.entries(files)) {
    if (!productionPath(file)) continue
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    const visit = (node: ts.Node): void => {
      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'Error' &&
        REFUSING.test(messageText(node.arguments?.[0]))
      ) {
        found.push({ file, line: lineOf(source, node) })
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return found
}

export function handBuiltRefusalViolations(
  found: readonly HandBuiltRefusal[],
  baseline: HandBuiltRefusalBaseline,
): string[] {
  if (found.length > baseline.count)
    return [
      `${found.length} hand-built refusals, baseline allows ${baseline.count}; build the new one with refusal(code, condition, remedy) and throw new RefusalError(...) (new Error(renderRefusal(...)) in shared/ and scripts/):`,
      ...found.map(({ file, line }) => `${file}:${line}`),
    ]
  if (found.length < baseline.count)
    return [
      `hand-built refusals fell from ${baseline.count} to ${found.length}; lower "count" in scripts/quality/hand-built-refusals.json to ${found.length}`,
    ]
  return []
}

function check(): boolean {
  const files = Object.fromEntries(
    refusalSourceFiles().map((path) => [path, readFileSync(resolve(ROOT, path), 'utf8')]),
  )
  const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as HandBuiltRefusalBaseline
  const found = handBuiltRefusals(files)
  const violations = handBuiltRefusalViolations(found, baseline)
  for (const violation of violations) console.error(violation)
  if (process.argv.includes('--list'))
    for (const { file, line } of found) console.log(`${file}:${line}`)
  if (violations.length) return false
  console.log(`check-hand-built-refusals: ok (${found.length} hand-built refusals)`)
  return true
}

if (import.meta.main && !check()) process.exit(1)
