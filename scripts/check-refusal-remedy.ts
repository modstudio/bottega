import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Glob } from 'bun'
import * as ts from 'typescript'
import { type CheckVerdict, finishCheck } from '../shared/check-execution.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const BASELINE_PATH = resolve(ROOT, 'scripts/quality/refusal-remedy.json')
const RENDERER = 'shared/refusal.ts'

export type RefusalRemedyBaseline = {
  rawLiterals: Record<string, number>
  missingRemedies: Record<string, number>
  forwardedOutputWithoutRemedy: Record<string, number>
  commandCases: Record<string, { test?: string; exemption?: string }>
}

export type RefusalRemedyFindings = {
  rawLiterals: { file: string; line: number }[]
  missingRemedies: { file: string; line: number }[]
  forwardedOutputWithoutRemedy: { file: string; line: number }[]
  commandRemedies: { id: string; file: string; line: number }[]
  commandArgvs: { file: string; line: number; argv: string[] }[]
  unreadableRemedies: { file: string; line: number }[]
}

export function productionPath(path: string): boolean {
  return (
    path.endsWith('.ts') &&
    !path.endsWith('.test.ts') &&
    !path.endsWith('.d.ts') &&
    !path.includes('/test/')
  )
}

export function refusalSourceFiles(): string[] {
  return [
    'orchestrator/src/**/*.ts',
    'shared/**/*.ts',
    'hub/src/**/*.ts',
    'cli/**/*.ts',
    'scripts/**/*.ts',
  ]
    .flatMap((pattern) => [...new Glob(pattern).scanSync({ cwd: ROOT, onlyFiles: true })])
    .filter(productionPath)
    .filter((path) => path !== 'scripts/check-refusal-remedy.ts')
    .sort()
}

export function lineOf(source: ts.SourceFile, node: ts.Node): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
}

function propertyNamed(
  object: ts.ObjectLiteralExpression,
  name: string,
): ts.PropertyAssignment | null {
  const property = object.properties.find(
    (candidate) => ts.isPropertyAssignment(candidate) && candidate.name.getText() === name,
  )
  return property && ts.isPropertyAssignment(property) ? property : null
}

type RemedyKind = 'command' | 'other' | 'unreadable'
/** `file#name` to kind for each top-level helper or const whose definition is itself an inline kind object. */
type RemedyHelpers = ReadonlyMap<string, RemedyKind>

const REFUSAL_PASS_PORT = 'hub/src/refusal-pass-port.ts'

function worstKind(kinds: readonly RemedyKind[]): RemedyKind {
  if (kinds.includes('unreadable')) return 'unreadable'
  return kinds.includes('command') ? 'command' : 'other'
}

// Exempt: a bare identifier that is a parameter of an enclosing function is a forwarded remedy; it is checked where it is produced.
function isForwardedParameter(node: ts.Identifier): boolean {
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
    if (
      ts.isFunctionLike(current) &&
      current.parameters.some(
        (parameter) => ts.isIdentifier(parameter.name) && parameter.name.text === node.text,
      )
    ) {
      return true
    }
  }
  return false
}

function unwrapped(node: ts.Expression): ts.Expression {
  let current = node
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression
  }
  return current
}

type ImportBinding = { from: string; name: string }

/** The module and exported name a local identifier was imported as, or null when it was not imported by name. */
function importBinding(source: ts.SourceFile, local: string): ImportBinding | null {
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue
    const clause = statement.importClause
    if (!clause?.namedBindings || clause.isTypeOnly || !ts.isNamedImports(clause.namedBindings)) {
      continue
    }
    for (const element of clause.namedBindings.elements) {
      if (!element.isTypeOnly && element.name.text === local) {
        return {
          from: statement.moduleSpecifier.text,
          name: (element.propertyName ?? element.name).text,
        }
      }
    }
  }
  return null
}

function moduleCandidates(importer: string, specifier: string): string[] {
  if (!specifier.startsWith('.')) return []
  const target = normalize(join(dirname(importer), specifier))
  return [target, `${target}.ts`, join(target, 'index.ts')]
}

/** Pass calls and local modules reachable by one import hop from a source file. */
export function refusalPassReachFacts(
  file: string,
  text: string,
): { callsPass: boolean; imports: string[] } {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const candidates = new Set<string>()
  let callsPass = false
  const add = (specifier: string): void => {
    for (const candidate of moduleCandidates(file, specifier)) candidates.add(candidate)
  }
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      add(node.moduleSpecifier.text)
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      add(node.arguments[0].text)
    }
    if (ts.isCallExpression(node)) {
      const expression = node.expression
      if (
        (ts.isIdentifier(expression) && expression.text === 'passRefusal') ||
        (ts.isPropertyAccessExpression(expression) && expression.name.text === 'pass')
      ) {
        callsPass = true
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return { callsPass, imports: [...candidates] }
}

/** The kind of a helper this file imported by name, found in the exporting module and nowhere else. */
function importedKind(name: ts.Identifier, helpers: RemedyHelpers): RemedyKind {
  const source = name.getSourceFile()
  const imported = importBinding(source, name.text)
  if (!imported) return 'unreadable'
  for (const target of moduleCandidates(source.fileName, imported.from)) {
    const kind = helpers.get(`${target}#${imported.name}`)
    if (kind) return kind
  }
  return 'unreadable'
}

/** `refusalPass().remedy(code)` from the hub's refusal pass port is always an edit remedy. */
function isRefusalPassRemedy(node: ts.Expression): boolean {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false
  const port = node.expression.expression
  if (node.expression.name.text !== 'remedy' || !ts.isCallExpression(port)) return false
  if (!ts.isIdentifier(port.expression)) return false
  const source = node.getSourceFile()
  const imported = importBinding(source, port.expression.text)
  return (
    imported?.name === 'refusalPass' &&
    moduleCandidates(source.fileName, imported.from).includes(REFUSAL_PASS_PORT)
  )
}

// Exempt: a helper call or const reference (local or indexed) is readable only when its definition is an inline kind object this check scans.
function namedRemedyKind(node: ts.Expression, helpers: RemedyHelpers, depth: number): RemedyKind {
  if (isRefusalPassRemedy(node)) return 'other'
  const name = ts.isCallExpression(node) ? node.expression : node
  if (!ts.isIdentifier(name)) return 'unreadable'
  for (let scope: ts.Node | undefined = name.parent; scope; scope = scope.parent) {
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue
    const local = scopeDefinitions(scope).get(name.text) ?? []
    if (local.length > 0 && depth < 4) {
      return worstKind(
        local.flatMap((definition) =>
          definition.values.map((value) => commandRemedy(value, helpers, depth + 1)),
        ),
      )
    }
  }
  return importedKind(name, helpers)
}

/** A remedy is a command, another inline kind, or unreadable (a template, spread or unresolvable name). */
function commandRemedy(
  argument: ts.Expression | undefined,
  helpers: RemedyHelpers,
  depth = 0,
): RemedyKind {
  if (!argument || remedyMayBeMissing(argument)) return 'other'
  const node = unwrapped(argument)
  if (ts.isArrayLiteralExpression(node)) {
    return worstKind(node.elements.map((element) => commandRemedy(element, helpers, depth)))
  }
  if (ts.isSpreadElement(node)) return commandRemedy(node.expression, helpers, depth)
  if (ts.isConditionalExpression(node)) {
    return worstKind([
      commandRemedy(node.whenTrue, helpers, depth),
      commandRemedy(node.whenFalse, helpers, depth),
    ])
  }
  if (ts.isObjectLiteralExpression(node)) {
    const kindValue = propertyNamed(node, 'kind')?.initializer
    const kind = kindValue ? unwrapped(kindValue) : undefined
    if (!kind || !ts.isStringLiteral(kind)) return 'unreadable'
    return kind.text === 'command' ? 'command' : 'other'
  }
  if (ts.isIdentifier(node) && isForwardedParameter(node)) return 'other'
  const mapped = mapCallback(node)
  if (mapped)
    return worstKind(
      returnedExpressions(mapped.body).map((value) => commandRemedy(value, helpers, depth)),
    )
  return ts.isCallExpression(node) || ts.isIdentifier(node)
    ? namedRemedyKind(node, helpers, depth)
    : 'unreadable'
}

// Exempt: list.map(callback) is readable when the callback itself returns inline kind objects.
function mapCallback(node: ts.Expression): ts.ArrowFunction | ts.FunctionExpression | null {
  if (
    !ts.isCallExpression(node) ||
    !ts.isPropertyAccessExpression(node.expression) ||
    node.expression.name.text !== 'map'
  ) {
    return null
  }
  const callback = node.arguments[0]
  return callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))
    ? callback
    : null
}

function returnedExpressions(body: ts.ConciseBody): ts.Expression[] {
  if (!ts.isBlock(body)) return [body]
  const found: ts.Expression[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) return
    if (ts.isReturnStatement(node) && node.expression) found.push(node.expression)
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(body, visit)
  return found
}

function helperDefinition(statement: ts.Statement): HelperDefinition[] {
  if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
    return [{ name: statement.name.text, values: returnedExpressions(statement.body) }]
  }
  if (!ts.isVariableStatement(statement)) return []
  return statement.declarationList.declarations.flatMap((declaration) => {
    const init = declaration.initializer
    if (!init || !ts.isIdentifier(declaration.name)) return []
    const values =
      ts.isArrowFunction(init) || ts.isFunctionExpression(init)
        ? returnedExpressions(init.body)
        : [init]
    return [{ name: declaration.name.text, values }]
  })
}

type HelperDefinition = { name: string; values: ts.Expression[] }
const SCOPE_INDEX = new WeakMap<ts.Node, Map<string, HelperDefinition[]>>()

/** A scope's helper definitions by name, built once per scope rather than rescanned on every lookup. */
function scopeDefinitions(scope: ts.Block | ts.SourceFile): Map<string, HelperDefinition[]> {
  const cached = SCOPE_INDEX.get(scope)
  if (cached) return cached
  const index = new Map<string, HelperDefinition[]>()
  for (const definition of scope.statements.flatMap(helperDefinition)) {
    index.set(definition.name, [...(index.get(definition.name) ?? []), definition])
  }
  SCOPE_INDEX.set(scope, index)
  return index
}

/** Index every top-level helper or const by the kind its definition resolves to; a name defined twice differently is unreadable. */
function remedyHelpers(sources: readonly ts.SourceFile[]): RemedyHelpers {
  let helpers = new Map<string, RemedyKind>()
  for (let round = 0; round < 3; round++) {
    const next = new Map<string, RemedyKind>()
    for (const source of sources) {
      for (const definition of source.statements.flatMap(helperDefinition)) {
        const kind =
          definition.values.length === 0
            ? 'unreadable'
            : worstKind(definition.values.map((value) => commandRemedy(value, helpers)))
        const key = `${source.fileName}#${definition.name}`
        const earlier = next.get(key)
        next.set(key, earlier && earlier !== kind ? 'unreadable' : kind)
      }
    }
    helpers = next
  }
  return helpers
}

/** Pure judgment of remedy text: an account config set must carry its reach. */
export function accountRemedyReachFinding(text: string): string | null {
  if (!text.includes('config set') || !text.includes('--account') || text.includes('--reach'))
    return null
  return 'config set --account stores in the active space only; add `--reach all` (argv: `--reach`, `all`) to the remedy'
}

/** The same judgment over a command remedy argv. */
export function accountArgvReachFinding(argv: readonly string[]): string | null {
  return accountRemedyReachFinding(argv.join(' '))
}

function argvLiteral(argument: ts.Expression | undefined): string[] | null {
  if (!argument || !ts.isObjectLiteralExpression(argument)) return null
  const argv = propertyNamed(argument, 'argv')?.initializer
  if (!argv || !ts.isArrayLiteralExpression(argv)) return null
  return argv.elements.map((element) =>
    ts.isStringLiteralLike(element) ? element.text : '<expression>',
  )
}

function recordCommandArgv(
  findings: RefusalRemedyFindings,
  file: string,
  source: ts.SourceFile,
  node: ts.Node,
  argument: ts.Expression | undefined,
): void {
  const argv = argvLiteral(argument)
  if (argv) findings.commandArgvs.push({ file, line: lineOf(source, node), argv })
}

function refusalImportBindings(
  file: string,
  statement: ts.Statement,
): ts.NamedImportBindings | null {
  if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
    return null
  const clause = statement.importClause
  if (
    !clause?.namedBindings ||
    clause.isTypeOnly ||
    normalize(join(dirname(file), statement.moduleSpecifier.text)) !== RENDERER
  )
    return null
  return clause.namedBindings
}

export function refusalBindings(
  file: string,
  source: ts.SourceFile,
  importedNames: ReadonlySet<string> = new Set(['refusal']),
): {
  named: Set<string>
  namespaces: Set<string>
} {
  const named = new Set<string>()
  const namespaces = new Set<string>()
  for (const statement of source.statements) {
    const bindings = refusalImportBindings(file, statement)
    if (!bindings) continue
    if (ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        if (!element.isTypeOnly && importedNames.has((element.propertyName ?? element.name).text))
          named.add(element.name.text)
      }
    } else if (ts.isNamespaceImport(bindings)) {
      namespaces.add(bindings.name.text)
    }
  }
  return { named, namespaces }
}

export function isRefusalCall(
  expression: ts.LeftHandSideExpression,
  bindings: ReturnType<typeof refusalBindings>,
  importedNames: ReadonlySet<string> = new Set(['refusal']),
): boolean {
  if (ts.isIdentifier(expression)) return bindings.named.has(expression.text)
  return (
    ts.isPropertyAccessExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    bindings.namespaces.has(expression.expression.text) &&
    importedNames.has(expression.name.text)
  )
}

function enclosingName(node: ts.Node): string {
  let current: ts.Node | undefined = node.parent
  while (current) {
    if ((ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) && current.name)
      return current.name.getText()
    if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name)) return current.name.text
    current = current.parent
  }
  return '<top-level>'
}

function descendant(node: ts.Node, predicate: (candidate: ts.Node) => boolean): boolean {
  if (predicate(node)) return true
  let found = false
  ts.forEachChild(node, (child) => {
    if (!found && descendant(child, predicate)) found = true
  })
  return found
}

function forwardsSubprocessOutput(node: ts.Node): boolean {
  return descendant(
    node,
    (candidate) =>
      (ts.isPropertyAccessExpression(candidate) &&
        (candidate.name.text === 'stderr' || candidate.name.text === 'stdout')) ||
      (ts.isIdentifier(candidate) && (candidate.text === 'stderr' || candidate.text === 'stdout')),
  )
}

function importedRefusalHasRemedy(
  node: ts.Node,
  codedBindings: ReturnType<typeof refusalBindings>,
): boolean {
  if (!ts.isCallExpression(node) || !isRefusalCall(node.expression, codedBindings)) return false
  const remedy = node.arguments[2]
  return remedy !== undefined && !remedyMayBeMissing(remedy)
}

function remedyMayBeMissing(node: ts.Expression): boolean {
  if (ts.isIdentifier(node) && node.text === 'undefined') return true
  return (
    ts.isConditionalExpression(node) &&
    (remedyMayBeMissing(node.whenTrue) || remedyMayBeMissing(node.whenFalse))
  )
}

function recordRemedy(
  findings: RefusalRemedyFindings,
  file: string,
  source: ts.SourceFile,
  node: ts.CallExpression,
  remedy: ts.Expression | undefined,
  helpers: RemedyHelpers,
): void {
  recordCommandArgv(findings, file, source, node, remedy)
  const kind = commandRemedy(remedy, helpers)
  if (kind === 'command') {
    findings.commandRemedies.push({
      id: `${file}#${enclosingName(node)}`,
      file,
      line: lineOf(source, node),
    })
  } else if (kind === 'unreadable') {
    findings.unreadableRemedies.push({ file, line: lineOf(source, node) })
  }
}

export function refusalRemedyFindings(
  files: Readonly<Record<string, string>>,
): RefusalRemedyFindings {
  const findings: RefusalRemedyFindings = {
    rawLiterals: [],
    missingRemedies: [],
    forwardedOutputWithoutRemedy: [],
    commandRemedies: [],
    commandArgvs: [],
    unreadableRemedies: [],
  }
  const parsed = Object.entries(files)
    .filter(([file]) => productionPath(file))
    .map(([file, text]) => ({
      file,
      source: ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true),
    }))
  const helpers = remedyHelpers(parsed.map(({ source }) => source))
  for (const { file, source } of parsed) {
    const codedBindings = refusalBindings(file, source, new Set(['refusal']))
    const remedyLineNames = new Set(['renderRemedyLine'])
    const remedyLineBindings = refusalBindings(file, source, remedyLineNames)
    const visit = (node: ts.Node): void => {
      if (
        file !== RENDERER &&
        (ts.isStringLiteral(node) ||
          ts.isNoSubstitutionTemplateLiteral(node) ||
          ts.isTemplateHead(node) ||
          ts.isTemplateMiddle(node) ||
          ts.isTemplateTail(node)) &&
        node.text.includes('cleared by:')
      ) {
        findings.rawLiterals.push({ file, line: lineOf(source, node) })
      }
      if (ts.isCallExpression(node) && isRefusalCall(node.expression, codedBindings)) {
        const remedy = node.arguments[2]
        if (!remedy || remedyMayBeMissing(remedy))
          findings.missingRemedies.push({ file, line: lineOf(source, node) })
        recordRemedy(findings, file, source, node, remedy, helpers)
      }
      if (
        ts.isCallExpression(node) &&
        isRefusalCall(node.expression, remedyLineBindings, remedyLineNames)
      ) {
        recordRemedy(findings, file, source, node, node.arguments[0], helpers)
      }
      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'Error' &&
        node.arguments?.[0] &&
        forwardsSubprocessOutput(node.arguments[0]) &&
        !node.arguments[0].getText(source).includes('cleared by:') &&
        !descendant(node.arguments[0], (candidate) =>
          importedRefusalHasRemedy(candidate, codedBindings),
        )
      ) {
        findings.forwardedOutputWithoutRemedy.push({ file, line: lineOf(source, node) })
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return findings
}

function testReference(value: string): { file: string; title: string } | null {
  const separator = value.indexOf(': ')
  if (separator < 1 || separator + 2 >= value.length) return null
  return { file: value.slice(0, separator), title: value.slice(separator + 2) }
}

function containsTestTitle(file: string, text: string, title: string): boolean {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  let found = false
  const visit = (node: ts.Node): void => {
    if (found) return
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      (node.expression.text === 'test' || node.expression.text === 'it') &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      node.arguments[0].text === title
    ) {
      found = true
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

function counts(findings: readonly { file: string }[]): Record<string, number> {
  const result: Record<string, number> = {}
  for (const finding of findings) result[finding.file] = (result[finding.file] ?? 0) + 1
  return result
}

function ratchetViolations(
  label: string,
  findings: readonly { file: string; line: number }[],
  baseline: Record<string, number>,
): string[] {
  const current = counts(findings)
  const violations: string[] = []
  for (const finding of findings) {
    const index = findings.filter((candidate) => candidate.file === finding.file).indexOf(finding)
    if (index >= (baseline[finding.file] ?? 0))
      violations.push(`${finding.file}:${finding.line}: new ${label} is not allowed`)
  }
  for (const [file, allowed] of Object.entries(baseline)) {
    const actual = current[file] ?? 0
    if (actual < allowed)
      violations.push(
        `${file}: ${label} baseline may only shrink; lower its count from ${allowed} to ${actual}`,
      )
  }
  return violations
}

function accountArgvViolations(argvs: RefusalRemedyFindings['commandArgvs']): string[] {
  return argvs.flatMap(({ file, line, argv }) => {
    const finding = accountArgvReachFinding(argv)
    return finding ? [`${file}:${line}: ${finding}`] : []
  })
}

export function refusalRemedyViolations(
  findings: RefusalRemedyFindings,
  baseline: RefusalRemedyBaseline,
  testFiles: Readonly<Record<string, string>> = {},
): string[] {
  const violations = [
    ...ratchetViolations('raw cleared-by literal', findings.rawLiterals, baseline.rawLiterals),
    ...ratchetViolations(
      'shape-built refusal without a remedy',
      findings.missingRemedies,
      baseline.missingRemedies,
    ),
    ...ratchetViolations(
      'forwarded subprocess output without a remedy',
      findings.forwardedOutputWithoutRemedy,
      baseline.forwardedOutputWithoutRemedy,
    ),
  ]
  violations.push(...accountArgvViolations(findings.commandArgvs))
  const actualCommands = new Set(findings.commandRemedies.map(({ id }) => id))
  for (const finding of findings.commandRemedies) {
    const record = baseline.commandCases[finding.id]
    if (!record)
      violations.push(
        `${finding.file}:${finding.line}: command remedy ${finding.id} needs a clearing test or exemption`,
      )
    else if (Boolean(record.test) === Boolean(record.exemption))
      violations.push(`${finding.id}: command remedy must record exactly one test or exemption`)
    else if (record.test) {
      const reference = testReference(record.test)
      if (!reference || !reference.file.endsWith('.test.ts')) {
        violations.push(`${finding.id}: clearing test must name a test file and title`)
      } else if (!(reference.file in testFiles)) {
        violations.push(`${finding.id}: clearing test file ${reference.file} does not exist`)
      } else if (!containsTestTitle(reference.file, testFiles[reference.file]!, reference.title)) {
        violations.push(
          `${finding.id}: clearing test file ${reference.file} does not contain test title "${reference.title}"`,
        )
      }
    }
  }
  for (const id of Object.keys(baseline.commandCases)) {
    if (!actualCommands.has(id)) violations.push(`${id}: stale command-remedy case must be removed`)
  }
  return violations
}

/** The check's conclusion: refuted by a violation, unchecked by a remedy it cannot read, or proved. */
export function refusalRemedyVerdict(
  findings: RefusalRemedyFindings,
  violations: readonly string[],
): CheckVerdict {
  if (violations.length) return { exit: 1, message: violations.join('\n') }
  const unreadable = findings.unreadableRemedies[0]
  if (unreadable) {
    return {
      exit: 77,
      message: `${findings.unreadableRemedies.length} refusal remedies are not an inline kind object, first ${unreadable.file}:${unreadable.line}; write the remedy inline as { kind: ..., ... }`,
    }
  }
  return {
    exit: 0,
    message: `check-refusal-remedy: ok (${findings.rawLiterals.length} raw literals, ${findings.missingRemedies.length} shape-built refusals without remedies, ${findings.forwardedOutputWithoutRemedy.length} forwarded subprocess outputs without remedies, ${findings.commandRemedies.length} command remedies)`,
  }
}

function check(): void {
  const files = Object.fromEntries(
    refusalSourceFiles().map((path) => [path, readFileSync(resolve(ROOT, path), 'utf8')]),
  )
  const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as RefusalRemedyBaseline
  const findings = refusalRemedyFindings(files)
  const testFiles = Object.fromEntries(
    Object.values(baseline.commandCases)
      .flatMap((record) => (record.test ? [testReference(record.test)] : []))
      .filter((reference): reference is { file: string; title: string } => Boolean(reference))
      .filter(({ file }) => existsSync(resolve(ROOT, file)))
      .map(({ file }) => [file, readFileSync(resolve(ROOT, file), 'utf8')]),
  )
  finishCheck(
    refusalRemedyVerdict(findings, refusalRemedyViolations(findings, baseline, testFiles)),
  )
}

if (import.meta.main) check()
