import { readFileSync } from 'node:fs'
import { extname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'
import { startBoundedSync } from '../shared/bounded-process.ts'
import { CONFIG_PATH_REPLACEMENTS } from '../shared/config-path-replacements.ts'
import { inspectionGitEnv } from '../shared/git.ts'
import { nulPathListArgs, splitNulPaths } from '../shared/git-path-list.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const DECLARATION = 'shared/config-path-replacements.ts'
const RETIRED_PATHS = Object.keys(CONFIG_PATH_REPLACEMENTS)
const LEGACY_IDENTITY_CONSTANTS = new Set([
  'CLAUDE_OAUTH_IDENTITY',
  'RECORD_MIGRATE_OPERATOR_CREDENTIAL.identity',
])

function isProductionSource(path: string): boolean {
  if (path === DECLARATION) return false
  if (/(^|\/)fixtures?(\/|$)/.test(path) || /\.test\.[^.]+$/.test(path)) return false
  if (path.endsWith('.ts') || path.endsWith('.tsx') || path.endsWith('.sh')) return true
  return path.startsWith('scripts/deploy/') && extname(path) === ''
}

function retiredPathsInText(text: string): string[] {
  return RETIRED_PATHS.filter((path) => text.includes(path))
}

function typescriptLiteralFindings(path: string, source: string): string[] {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    path.endsWith('.tsx') ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard,
    source,
  )
  const findings: string[] = []
  const literalKinds = new Set([
    ts.SyntaxKind.StringLiteral,
    ts.SyntaxKind.NoSubstitutionTemplateLiteral,
    ts.SyntaxKind.TemplateHead,
    ts.SyntaxKind.TemplateMiddle,
    ts.SyntaxKind.TemplateTail,
  ])
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if (literalKinds.has(token)) {
      for (const retired of retiredPathsInText(scanner.getTokenValue())) {
        const line = source.slice(0, scanner.getTokenPos()).split('\n').length
        findings.push(`${path}:${line}: string literal contains retired config path '${retired}'`)
      }
    }
  }
  return findings
}

function literalCredentialPath(call: ts.CallExpression): string | null {
  if (call.arguments.length !== 3) return null
  const parts = call.arguments.map((argument) => {
    if (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument))
      return argument.text
    if (argument.kind === ts.SyntaxKind.NullKeyword) return null
    return undefined
  })
  if (parts.some((part) => part === undefined)) return null
  return parts.filter((part): part is string => part !== null).join('/')
}

/** Maps each name bound by `const { provider, name, type } = <constant>` to its constant and property. */
function destructuredIdentityBindings(
  sourceFile: ts.SourceFile,
): Map<string, { base: string; property: string }> {
  const bindings = new Map<string, { base: string; property: string }>()
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      LEGACY_IDENTITY_CONSTANTS.has(node.initializer.getText(sourceFile))
    ) {
      for (const element of node.name.elements) {
        if (!ts.isIdentifier(element.name)) continue
        const property = element.propertyName?.getText(sourceFile) ?? element.name.text
        bindings.set(element.name.text, { base: node.initializer.getText(sourceFile), property })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return bindings
}

function legacyIdentityConstant(
  call: ts.CallExpression,
  sourceFile: ts.SourceFile,
  bindings: Map<string, { base: string; property: string }>,
): string | null {
  if (call.arguments.length !== 3) return null
  const properties = ['provider', 'name', 'type']
  const bases = call.arguments.map((argument, index) => {
    if (ts.isIdentifier(argument)) {
      const bound = bindings.get(argument.text)
      return bound !== undefined && bound.property === properties[index] ? bound.base : null
    }
    if (!ts.isPropertyAccessExpression(argument) || argument.name.text !== properties[index])
      return null
    return argument.expression.getText(sourceFile)
  })
  if (bases.some((base) => base === null) || new Set(bases).size !== 1) return null
  return LEGACY_IDENTITY_CONSTANTS.has(bases[0]!) ? bases[0]! : null
}

function isDirectReplacementArgument(call: ts.CallExpression): boolean {
  const parent = call.parent
  return (
    ts.isCallExpression(parent) &&
    parent.arguments[0] === call &&
    ts.isIdentifier(parent.expression) &&
    parent.expression.text === 'replacementConfigPath'
  )
}

function credentialIdentityFindings(path: string, source: string): string[] {
  if (!source.includes('credentialIdentityPath')) return []
  const sourceFile = ts.createSourceFile(
    path,
    source,
    ts.ScriptTarget.Latest,
    true,
    path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const findings: string[] = []
  const bindings = destructuredIdentityBindings(sourceFile)
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'credentialIdentityPath' &&
      !isDirectReplacementArgument(node)
    ) {
      const literalPath = literalCredentialPath(node)
      const identity = legacyIdentityConstant(node, sourceFile, bindings)
      if ((literalPath && RETIRED_PATHS.includes(literalPath)) || identity) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
        const detail = identity ? `legacy identity ${identity}` : `retired path '${literalPath}'`
        findings.push(
          `${path}:${line}: credentialIdentityPath builds ${detail} without replacementConfigPath`,
        )
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return findings
}

function shellLineLiterals(line: string): string[] {
  const literals: string[] = []
  let quote: "'" | '"' | null = null
  let literal = ''
  for (let offset = 0; offset < line.length; offset += 1) {
    const character = line[offset]!
    if (!quote && character === '#') break
    if (!quote && (character === "'" || character === '"')) {
      quote = character
      literal = ''
      continue
    }
    if (quote && character === quote && line[offset - 1] !== '\\') {
      literals.push(literal)
      quote = null
      continue
    }
    if (quote) literal += character
  }
  return literals
}

function shellLiteralFindings(path: string, source: string): string[] {
  const findings: string[] = []
  for (const [index, line] of source.split('\n').entries()) {
    for (const literal of shellLineLiterals(line))
      for (const retired of retiredPathsInText(literal))
        findings.push(
          `${path}:${index + 1}: string literal contains retired config path '${retired}'`,
        )
  }
  return findings
}

export function retiredConfigPathFindings(root: string, files: readonly string[]): string[] {
  return files
    .map((path) => (path.startsWith(root) ? relative(root, path) : path))
    .filter(isProductionSource)
    .sort()
    .flatMap((path) => {
      const source = readFileSync(resolve(root, path), 'utf8')
      return path.endsWith('.ts') || path.endsWith('.tsx')
        ? [...typescriptLiteralFindings(path, source), ...credentialIdentityFindings(path, source)]
        : shellLiteralFindings(path, source)
    })
}

function trackedFiles(root: string): string[] {
  const result = startBoundedSync(['git', ...nulPathListArgs(['ls-files'])], {
    budget: 'git-plumbing',
    cwd: root,
    env: inspectionGitEnv(),
  })
  if (result.exitCode !== 0) {
    throw new Error(
      'git ls-files could not list production sources; restore Git access and rerun bun scripts/check-retired-config-paths.ts',
    )
  }
  return splitNulPaths(result.stdout)
}

if (import.meta.main) {
  const startedAt = performance.now()
  const findings = retiredConfigPathFindings(ROOT, trackedFiles(ROOT))
  for (const finding of findings) console.error(finding)
  if (findings.length) process.exit(1)
  console.log(`retired config path guard: ${(performance.now() - startedAt).toFixed(1)}ms`)
}
