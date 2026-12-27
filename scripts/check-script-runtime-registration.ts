/** Finds standalone scripts that open the default store without registering its runtime. */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, normalize, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { importSpecifiers } from './import-scanner.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const SCRIPT_DIRECTORIES = ['scripts', 'orchestrator/scripts'] as const
const DEFAULT_STORE_MODULES = new Set([
  'orchestrator/src/database/db.ts',
  'orchestrator/src/project/project-read.ts',
  'orchestrator/src/project/projects.ts',
])
const SAFE_CALLS = new Set([
  'registerStandardRuntime',
  'registerStandardHooks',
  'openReadOnlyDatabase',
  'withReadOnlyDatabaseAccess',
  'withReadOnlyDatabase',
])

function sourcePaths(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return sourcePaths(path)
    const repoPath = relative(ROOT, path)
    return path.endsWith('.ts') && !path.endsWith('.test.ts') ? [repoPath] : []
  })
}

function resolvesToDefaultStore(file: string, specifier: string): boolean {
  if (!specifier.startsWith('.')) return false
  const resolved = normalize(join(dirname(file), specifier))
  return DEFAULT_STORE_MODULES.has(resolved) || DEFAULT_STORE_MODULES.has(`${resolved}.ts`)
}

function unresolvedDynamicTargetsStore(file: string, locations: readonly string[]): boolean {
  return locations.some((location) =>
    [...DEFAULT_STORE_MODULES].some((target) => {
      const relativeTarget = relative(dirname(file), target).replace(/^(\.\.\/)+/, '')
      return location.includes(target) || location.includes(relativeTarget)
    }),
  )
}

function callName(expression: ts.LeftHandSideExpression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text
  if (
    ts.isElementAccessExpression(expression) &&
    expression.argumentExpression &&
    (ts.isStringLiteral(expression.argumentExpression) ||
      ts.isNoSubstitutionTemplateLiteral(expression.argumentExpression))
  ) {
    return expression.argumentExpression.text
  }
  return undefined
}

function callsSafeOpener(source: string): boolean {
  const sourceFile = ts.createSourceFile(
    'script.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  )
  let safe = false
  function visit(node: ts.Node): void {
    if (safe) return
    if (ts.isCallExpression(node) && SAFE_CALLS.has(callName(node.expression) ?? '')) {
      safe = true
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return safe
}

function bindingOnlyTypeImports(source: string): Set<string> {
  const sourceFile = ts.createSourceFile(
    'script.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  )
  const typeOnly = new Set<string>()
  const value = new Set<string>()
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      continue
    }
    const clause = statement.importClause
    const onlyTypeBindings =
      clause !== undefined &&
      clause.name === undefined &&
      clause.namedBindings !== undefined &&
      ts.isNamedImports(clause.namedBindings) &&
      clause.namedBindings.elements.every((element) => element.isTypeOnly)
    ;(onlyTypeBindings ? typeOnly : value).add(statement.moduleSpecifier.text)
  }
  for (const specifier of value) typeOnly.delete(specifier)
  return typeOnly
}

/** Decide which repo-relative standalone script sources lack a safe default-store opener. */
export function scriptRuntimeRegistrationFindings(
  files: Readonly<Record<string, string>>,
): string[] {
  return Object.entries(files)
    .sort(([left], [right]) => left.localeCompare(right))
    .flatMap(([file, source]) => {
      const imports = importSpecifiers(source)
      const bindingOnlyTypes = bindingOnlyTypeImports(source)
      const importsDefaultStore = imports.specifiers.some(
        (specifier) => !bindingOnlyTypes.has(specifier) && resolvesToDefaultStore(file, specifier),
      )
      const opensStoreOrIsUndecidable =
        importsDefaultStore || unresolvedDynamicTargetsStore(file, imports.unresolvedDynamic)
      return opensStoreOrIsUndecidable && !callsSafeOpener(source) ? [file] : []
    })
}

if (import.meta.main) {
  const files = Object.fromEntries(
    SCRIPT_DIRECTORIES.flatMap((directory) => sourcePaths(join(ROOT, directory)))
      .sort()
      .map((path) => [path, readFileSync(join(ROOT, path), 'utf8')]),
  )
  const findings = scriptRuntimeRegistrationFindings(files)
  for (const file of findings) {
    console.error(
      `${file}: register the standard runtime/hooks or call a read-only database opener before opening the default store`,
    )
  }
  console.log(findings.length)
  if (findings.length > 0) process.exit(1)
}
