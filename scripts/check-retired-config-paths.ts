import { readFileSync } from 'node:fs'
import { extname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'
import { CONFIG_PATH_REPLACEMENTS } from '../shared/config-path-replacements.ts'
import { startBoundedSync } from '../shared/bounded-process.ts'
import { inspectionGitEnv } from '../shared/git.ts'
import { nulPathListArgs, splitNulPaths } from '../shared/git-path-list.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const DECLARATION = 'shared/config-path-replacements.ts'
const RETIRED_PATHS = Object.keys(CONFIG_PATH_REPLACEMENTS)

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
        ? typescriptLiteralFindings(path, source)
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
