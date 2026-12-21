// concern: proof-site-measurement
/** Refuses a registered class C5 verdict site that has no proof test, a rising pending count, or a catch that reads failure as empty. */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'
import { type CheckVerdict, finishCheck } from '../shared/check-execution.ts'
import {
  measureProofSites,
  type ProofSite,
  proofTestFound,
  readProofSites,
  readSiteFiles,
} from './measure-proof-sites.ts'

const ALLOW_MARKER = 'proof-site-allow:'
const BASELINE_PATH = 'scripts/quality/proof-sites-pending.json'

function isEmptyValue(expression: ts.Expression | undefined): boolean {
  if (!expression) return true
  if (ts.isParenthesizedExpression(expression)) return isEmptyValue(expression.expression)
  if (ts.isArrayLiteralExpression(expression)) return expression.elements.length === 0
  if (ts.isObjectLiteralExpression(expression)) return expression.properties.length === 0
  if (expression.kind === ts.SyntaxKind.NullKeyword) return true
  return ts.isIdentifier(expression) && expression.text === 'undefined'
}

/** Whether a function body, not counting nested functions, returns an empty value. */
function returnsEmpty(body: ts.ConciseBody): boolean {
  if (!ts.isBlock(body)) return isEmptyValue(body)
  let found = false
  const visit = (node: ts.Node) => {
    if (found || ts.isFunctionLike(node)) return
    if (ts.isReturnStatement(node) && isEmptyValue(node.expression)) found = true
    else ts.forEachChild(node, visit)
  }
  visit(body)
  return found
}

function catchCallback(node: ts.Node): ts.ArrowFunction | ts.FunctionExpression | null {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return null
  if (node.expression.name.text !== 'catch') return null
  const callback = node.arguments[0]
  if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)))
    return callback
  return null
}

/** The catch handlers of a file, each with the node whose line carries its allow comment. */
function catchHandlers(node: ts.Node): { at: ts.Node; body: ts.ConciseBody }[] {
  if (ts.isCatchClause(node)) return [{ at: node, body: node.block }]
  const callback = catchCallback(node)
  if (callback && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression))
    return [{ at: node.expression.name, body: callback.body }]
  return []
}

/** The lines of every catch whose body returns an empty value with no allow comment above it. */
export function emptyCatchLines(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const lines = text.split('\n')
  const found: string[] = []
  const visit = (node: ts.Node) => {
    for (const { at, body } of catchHandlers(node)) {
      const line = source.getLineAndCharacterOfPosition(at.getStart(source)).line
      const allowed = (lines[line - 1] ?? '').includes(ALLOW_MARKER)
      if (!allowed && returnsEmpty(body)) found.push(`${path}:${line + 1}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

type ProofSitesFacts = {
  sites: readonly ProofSite[]
  fileText: Readonly<Record<string, string | null>>
  baseline: number
}

function proofViolations(sites: readonly ProofSite[], fileText: ProofSitesFacts['fileText']) {
  const violations: string[] = []
  for (const site of sites) {
    if (site.status !== 'migrated') continue
    if (!site.proof) {
      violations.push(
        `${site.id}: is migrated but names no proof; add proof { file, test } to scripts/proof-sites.json`,
      )
    } else if (fileText[site.proof.file] == null) {
      violations.push(`${site.id}: proof file ${site.proof.file} is missing`)
    } else if (!proofTestFound(site, fileText)) {
      violations.push(`${site.id}: test "${site.proof.test}" is not in ${site.proof.file}`)
    }
  }
  return violations
}

function ratchetViolation(pending: number, baseline: number): string | null {
  if (pending > baseline)
    return `${pending} pending proof sites, baseline allows ${baseline}; migrate the site or register it as exempt with a reason in scripts/proof-sites.json`
  if (pending < baseline)
    return `pending proof sites fell from ${baseline} to ${pending}; lower the number in ${BASELINE_PATH} to ${pending}`
  return null
}

/** The check's conclusion over the register and the text of every file it names. */
export function proofSitesVerdict({ sites, fileText, baseline }: ProofSitesFacts): CheckVerdict {
  const measured = measureProofSites(sites, fileText)
  const violations = [...measured.broken, ...proofViolations(sites, fileText)]
  const ratchet = ratchetViolation(measured.pending, baseline)
  if (ratchet) violations.push(ratchet)
  for (const file of new Set(sites.map((site) => site.file))) {
    for (const line of emptyCatchLines(file, fileText[file] ?? '')) {
      violations.push(
        `${line}: a catch returns an empty value in a registered proof site; return a non-pass, or put "${ALLOW_MARKER} <reason>" on the line above`,
      )
    }
  }
  if (violations.length) {
    return { exit: 1, message: ['proof sites check failed', ...violations].join('\n') }
  }
  return {
    exit: 0,
    message: `proof sites check passed (${measured.total} registered, ${measured.pending} pending, ${measured.proofFound} proofs found)`,
  }
}

function main(): void {
  const root = fileURLToPath(new URL('..', import.meta.url))
  let facts: ProofSitesFacts
  try {
    const sites = readProofSites(root)
    const baseline: unknown = JSON.parse(readFileSync(`${root}${BASELINE_PATH}`, 'utf8'))
    if (typeof baseline !== 'number' || !Number.isInteger(baseline) || baseline < 0)
      throw new Error(`${BASELINE_PATH} is not a count`)
    facts = { sites, fileText: readSiteFiles(root, sites), baseline }
  } catch (error) {
    // Both files are tracked, so one that cannot be read is a defect in the tree, not a missing input.
    finishCheck({
      exit: 1,
      message: `scripts/proof-sites.json or ${BASELINE_PATH} cannot be read (${error instanceof Error ? error.message : String(error)}); restore the tracked file`,
    })
    return
  }
  finishCheck(proofSitesVerdict(facts))
}

if (import.meta.main) main()
