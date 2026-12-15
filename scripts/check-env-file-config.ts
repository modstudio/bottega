#!/usr/bin/env bun
/** Refuses production code that reintroduces an env file as a configuration source. */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'
import { sourceFiles } from './source-analysis.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const SOURCE_ROOTS = ['orchestrator', 'hub', 'shared', 'cli'] as const
// Reads the retired config-root env file solely to migrate and delete it.
const MIGRATION = 'orchestrator/src/database/machine-config-migration.ts'
// A project register connection names project-owned data inside that project, not Bottega config.
const PROJECT_CONNECTION_ADAPTER = 'orchestrator/src/recipe/database-connection.ts'
const FILE_READERS = new Set(['readFile', 'readFileSync', 'Bun.file'])

function productionTypeScript(path: string): boolean {
  return (
    (path.endsWith('.ts') || path.endsWith('.tsx')) &&
    !path.endsWith('.test.ts') &&
    !path.endsWith('.test.tsx') &&
    !path.endsWith('.fixture.ts') &&
    !/(^|\/)test(\/|$)/.test(path)
  )
}

function containsEnvFileLiteral(node: ts.Node): boolean {
  let found = false
  const visit = (child: ts.Node): void => {
    if (
      (ts.isStringLiteral(child) ||
        ts.isNoSubstitutionTemplateLiteral(child) ||
        ts.isTemplateHead(child) ||
        ts.isTemplateMiddle(child) ||
        ts.isTemplateTail(child)) &&
      /(^|[/\\])[^/\\]*\.env(?:$|[/\\])/.test(child.text)
    ) {
      found = true
      return
    }
    if (!found) ts.forEachChild(child, visit)
  }
  visit(node)
  return found
}

function parserImport(node: ts.ImportDeclaration): boolean {
  const module = ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : ''
  if (module === 'dotenv' || module.startsWith('dotenv/')) return true
  if (module !== 'node:util') return false
  return Boolean(
    node.importClause?.namedBindings &&
      ts.isNamedImports(node.importClause.namedBindings) &&
      node.importClause.namedBindings.elements.some((element) => element.name.text === 'parseEnv'),
  )
}

/** Report env-file configuration sources in already-loaded production files. */
export function envFileConfigViolations(
  files: readonly { path: string; source: string }[],
): string[] {
  const violations: string[] = []
  for (const file of files) {
    if (file.path === MIGRATION || file.path === PROJECT_CONNECTION_ADAPTER) continue
    const sourceFile = ts.createSourceFile(
      file.path,
      file.source,
      ts.ScriptTarget.Latest,
      true,
      file.path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    )
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && parserImport(node)) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
        violations.push(`${file.path}:${line}: env-file parser imported as a configuration source`)
      }
      if (ts.isCallExpression(node)) {
        const callee = node.expression.getText(sourceFile)
        if (FILE_READERS.has(callee) && node.arguments.some(containsEnvFileLiteral)) {
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
          violations.push(`${file.path}:${line}: ${callee} reads a .env path as configuration`)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sourceFile)
  }
  return violations
}

if (import.meta.main) {
  const files = sourceFiles(ROOT, SOURCE_ROOTS, productionTypeScript).map((path) => ({
    path,
    source: readFileSync(resolve(ROOT, path), 'utf8'),
  }))
  const violations = envFileConfigViolations(files)
  if (violations.length) {
    console.error(violations.join('\n'))
    process.exit(1)
  }
  console.log('env-file config check passed')
}
