// Class guard for DEV-2964: a doc's owner space comes from its project's declared space or the
// personal space, never from the session's active space. A function under orchestrator/src/record
// or orchestrator/src/doc that decides a doc's owner space, or hands facts to one that does, must
// not read the active space.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'
import { sourceFiles } from './source-analysis.ts'

const startedAt = performance.now()
const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const SOURCE_ROOTS = ['orchestrator/src/record', 'orchestrator/src/doc'] as const

/** Functions whose answer is a doc's owner space; their whole text, types included, is scanned. */
const OWNER_DECISIONS: ReadonlySet<string> = new Set([
  'recordCacheAddressOwner',
  'recordCacheSpaceOwnsAddress',
  'localDocOwnerSpace',
  'docOwnerSpace',
])
/** Functions that carry the facts of an owner decision; a caller of one is scanned too. */
const OWNER_CONSUMERS: ReadonlySet<string> = new Set([
  ...OWNER_DECISIONS,
  'feedEntryOwned',
  'applyPage',
  'applyDocPage',
])
/** Type aliases that carry the facts of an owner decision. */
const OWNER_FACT_TYPES: ReadonlySet<string> = new Set(['Ownership'])
const ACTIVE_SPACE_NAMES: ReadonlySet<string> = new Set([
  'activeSpaceId',
  'activeRecordSpace',
  'activeSpace',
])

export type DocOwnerActiveSpaceFinding = {
  file: string
  line: number
  name: string
  reason: string
}

function productionTypeScript(path: string): boolean {
  return path.endsWith('.ts') && !path.endsWith('.test.ts') && !path.endsWith('.fixture.ts')
}

function functionName(node: ts.Node): string | null {
  if (ts.isFunctionDeclaration(node) && node.name) return node.name.text
  if (
    (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
    ts.isVariableDeclaration(node.parent) &&
    ts.isIdentifier(node.parent.name)
  )
    return node.parent.name.text
  return null
}

function calledNames(node: ts.Node): Set<string> {
  const names = new Set<string>()
  const visit = (child: ts.Node): void => {
    if (ts.isCallExpression(child) && ts.isIdentifier(child.expression))
      names.add(child.expression.text)
    ts.forEachChild(child, visit)
  }
  visit(node)
  return names
}

function activeSpaceReads(node: ts.Node, includeTypes: boolean): ts.Identifier[] {
  const found: ts.Identifier[] = []
  const visit = (child: ts.Node): void => {
    if (!includeTypes && ts.isTypeNode(child)) return
    if (
      ts.isIdentifier(child) &&
      ACTIVE_SPACE_NAMES.has(child.text) &&
      !ts.isImportSpecifier(child.parent)
    )
      found.push(child)
    ts.forEachChild(child, visit)
  }
  visit(node)
  return found
}

/** Pure scan of the given sources; `files` maps a repository path to its text. */
export function docOwnerActiveSpaceFindings(
  files: Readonly<Record<string, string>>,
): DocOwnerActiveSpaceFinding[] {
  const findings: DocOwnerActiveSpaceFinding[] = []
  for (const [path, source] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    if (!productionTypeScript(path)) continue
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const report = (name: string, reason: string, reads: readonly ts.Identifier[]): void => {
      for (const read of reads)
        findings.push({
          file: path,
          line: file.getLineAndCharacterOfPosition(read.getStart(file)).line + 1,
          name,
          reason,
        })
    }
    const visit = (node: ts.Node): void => {
      const name = functionName(node)
      if (name) {
        const decides = OWNER_DECISIONS.has(name)
        const consumes = [...calledNames(node)].some((called) => OWNER_CONSUMERS.has(called))
        if (decides || consumes)
          report(
            name,
            decides ? 'decides a doc owner space' : 'passes facts to a doc owner decision',
            activeSpaceReads(node, decides),
          )
      }
      if (ts.isTypeAliasDeclaration(node) && OWNER_FACT_TYPES.has(node.name.text))
        report(
          node.name.text,
          'types the facts of a doc owner decision',
          activeSpaceReads(node, true),
        )
      ts.forEachChild(node, visit)
    }
    visit(file)
  }
  return findings
}

export function docOwnerActiveSpaceViolations(
  findings: readonly DocOwnerActiveSpaceFinding[],
): string[] {
  return findings.map(
    (finding) =>
      `${finding.file}:${finding.line}: ${finding.name} ${finding.reason} and reads the active space; a doc's owner is its project's declared space or the personal space (recordCacheAddressOwner)`,
  )
}

export function docOwnerActiveSpaceSourceViolations(): string[] {
  const files = Object.fromEntries(
    sourceFiles(ROOT, SOURCE_ROOTS, productionTypeScript).map((path) => [
      path,
      readFileSync(resolve(ROOT, path), 'utf8'),
    ]),
  )
  return docOwnerActiveSpaceViolations(docOwnerActiveSpaceFindings(files))
}

if (import.meta.main) {
  const violations = docOwnerActiveSpaceSourceViolations()
  for (const violation of violations) console.error(violation)
  if (violations.length) process.exit(1)
  console.log(`doc owner active-space guard: ok ${(performance.now() - startedAt).toFixed(1)}ms`)
}
