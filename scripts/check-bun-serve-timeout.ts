#!/usr/bin/env bun
/**
 * Refuse servers that ship with Bun's changing default idle timeout.
 * Release smoke harnesses under scripts/ are deliberately outside this guard.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'
import { type CheckVerdict, finishCheck } from '../shared/check-execution.ts'
import { isProductionSourceFile } from './architecture-undeclared-modules.ts'

const SOURCE_ROOTS = ['hub/src', 'orchestrator/src', 'shared']
const SOURCE_FILE = /\.[cm]?[jt]sx?$/

const BUN_MENTION = /\bBun\b|['"]bun['"]/

function parseProduction(sourceText: string, path: string): ts.SourceFile | null {
  if (!isProductionSourceFile(path.replaceAll('\\', '/')) || !BUN_MENTION.test(sourceText)) {
    return null
  }
  return ts.createSourceFile(path, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
}

function isServeName(node: ts.Expression): boolean {
  return ts.isStringLiteralLike(node) && node.text === 'serve'
}

function bunValueHolder(node: ts.Node): ts.Node {
  let holder = node
  while (
    ts.isParenthesizedExpression(holder.parent) ||
    ts.isAsExpression(holder.parent) ||
    ts.isNonNullExpression(holder.parent)
  ) {
    holder = holder.parent
  }
  return holder
}

// Exempt: Bun in a type position (typeof Bun.x, Bun.Subprocess) or passed as an argument (spyOn(Bun, ...)) cannot alias serve; only stored values do.
function isStoredValue(holder: ts.Node): boolean {
  const parent = holder.parent
  if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) {
    return parent.initializer === holder
  }
  return (
    ts.isBinaryExpression(parent) &&
    parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    parent.right === holder
  )
}

function importsServeFromBun(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause
  const bindings = clause?.namedBindings
  if (clause?.name !== undefined) return true
  if (!bindings) return false
  return (
    ts.isNamespaceImport(bindings) ||
    bindings.elements.some((element) => (element.propertyName ?? element.name).text === 'serve')
  )
}

/** The uses of Bun that the inline idleTimeout rule cannot follow, one line each with its reason. */
function unjudgedBunUse(node: ts.Node): string | null {
  if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression)) {
    return node.expression.text === 'Bun' && !isServeName(node.argumentExpression)
      ? 'computed access on Bun'
      : null
  }
  if (ts.isIdentifier(node) && node.text === 'Bun') {
    return isStoredValue(bunValueHolder(node))
      ? 'Bun stored as a value (alias or destructuring)'
      : null
  }
  if (
    ts.isImportDeclaration(node) &&
    ts.isStringLiteral(node.moduleSpecifier) &&
    node.moduleSpecifier.text === 'bun'
  ) {
    return importsServeFromBun(node) ? 'serve imported from bun' : null
  }
  return null
}

/** Return one-based lines of Bun uses this check cannot judge, each with why; such a file is unchecked. */
export function bunServeUnjudgedUses(
  sourceText: string,
  path: string,
): { line: number; reason: string }[] {
  const source = parseProduction(sourceText, path)
  if (!source) return []
  const uses: { line: number; reason: string }[] = []
  const visit = (node: ts.Node): void => {
    const reason = unjudgedBunUse(node)
    if (reason) {
      uses.push({
        line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        reason,
      })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return uses
}

function isBunServeAccess(
  node: ts.Node,
): node is ts.PropertyAccessExpression | ts.ElementAccessExpression {
  const named =
    (ts.isPropertyAccessExpression(node) && node.name.text === 'serve') ||
    (ts.isElementAccessExpression(node) && isServeName(node.argumentExpression))
  return named && ts.isIdentifier(node.expression) && node.expression.text === 'Bun'
}

function namesIdleTimeout(options: ts.ObjectLiteralExpression): boolean {
  return options.properties.some(
    (property) =>
      (ts.isPropertyAssignment(property) ||
        ts.isShorthandPropertyAssignment(property) ||
        ts.isMethodDeclaration(property) ||
        ts.isGetAccessorDeclaration(property) ||
        ts.isSetAccessorDeclaration(property)) &&
      property.name !== undefined &&
      (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
      property.name.text === 'idleTimeout',
  )
}

function provesIdleTimeout(access: ts.Node): boolean {
  const call =
    ts.isCallExpression(access.parent) && access.parent.expression === access
      ? access.parent
      : undefined
  const options = call?.arguments[0]
  return (
    options !== undefined &&
    ts.isObjectLiteralExpression(options) &&
    !options.properties.some(ts.isSpreadAssignment) &&
    namesIdleTimeout(options)
  )
}

/** Return one-based lines of Bun.serve uses that cannot prove an inline idleTimeout. */
export function bunServeTimeoutViolationLines(sourceText: string, path: string): number[] {
  const source = parseProduction(sourceText, path)
  if (!source) return []
  const violations: number[] = []

  const visit = (node: ts.Node): void => {
    if (isBunServeAccess(node)) {
      if (ts.isTypeQueryNode(node.parent)) return
      if (!provesIdleTimeout(node)) {
        violations.push(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return violations
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return entry.isFile() && SOURCE_FILE.test(entry.name) ? [path] : []
  })
}

/** The check's conclusion: refuted by a missing idleTimeout, unchecked by a Bun use it cannot judge, or proved. */
export function bunServeVerdict(
  violations: readonly string[],
  unjudged: readonly string[],
): CheckVerdict {
  if (violations.length) {
    return { exit: 1, message: `Bun.serve timeout check failed\n${violations.join('\n')}` }
  }
  if (unjudged.length) {
    return {
      exit: 77,
      message: `${unjudged.length} Bun use(s) the Bun.serve timeout check cannot judge, first ${unjudged[0]}; call Bun.serve directly with an inline idleTimeout`,
    }
  }
  return { exit: 0, message: 'Bun.serve timeout check passed' }
}

if (import.meta.main) {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
  const violations: string[] = []
  const unjudged: string[] = []
  for (const directory of SOURCE_ROOTS) {
    for (const absolute of sourceFiles(join(root, directory))) {
      const path = relative(root, absolute)
      const text = readFileSync(absolute, 'utf8')
      for (const line of bunServeTimeoutViolationLines(text, path)) {
        violations.push(`${path}:${line}: name idleTimeout inline in the Bun.serve options object`)
      }
      for (const use of bunServeUnjudgedUses(text, path)) {
        unjudged.push(`${path}:${use.line} (${use.reason})`)
      }
    }
  }
  finishCheck(bunServeVerdict(violations, unjudged))
}
