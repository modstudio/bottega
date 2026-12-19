/**
 * A fact is written in one place. An exported UPPER_CASE string constant of 12 or more
 * characters is that place: its owner. Any other production file that repeats the same
 * literal in quotes is a second spelling and a finding.
 *
 * Findings that exist on trunk live in scripts/owned-literals-baseline.json, which only
 * shrinks: a finding not in it fails, and an entry with no finding left fails until it is
 * removed. Only TypeScript production sources are scanned: SQL, shell and python files cannot
 * import a constant, so they stay out of scope until a separate measured slice. Tests, test-*.ts support, fixtures, stories, generated and declaration files are not
 * scanned; lowercase-word literals are not owners; OWNED_LITERAL_EXEMPTIONS names the rest.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'
import { gitAt } from '../shared/git'
import { isProductionSourceFile } from './architecture-undeclared-modules'
import { sourceFiles } from './source-analysis'

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const BASELINE_PATH = join(root, 'scripts', 'owned-literals-baseline.json')
const MIN_LITERAL_LENGTH = 12
const OWNER_NAME = /^[A-Z][A-Z0-9_]*$/
/** A superset of every file the AST rule can find an owner in: the parse decides, this only skips. */
const OWNER_PREFILTER = 'export const'
const BASELINE_RELATIVE_PATH = 'scripts/owned-literals-baseline.json'
const WRITE_BASELINE_FLAG = '--write-baseline'
const SCAN_ROOTS = [
  'orchestrator',
  'hub',
  'ops',
  'local-stack',
  'retrieval',
  'cli',
  'shared',
  'scripts',
] as const

export type OwnedLiteralSource = { path: string; text: string }
type OwnedLiteralOwner = { name: string; path: string; literal: string }
export type OwnedLiteralFinding = {
  path: string
  line: number
  literal: string
  owner: OwnedLiteralOwner
}
type OwnedLiteralBaselineEntry = {
  file: string
  literal: string
  owner: string
  count: number
}
export type OwnedLiteralBaseline = { entries: OwnedLiteralBaselineEntry[] }
/** Exactly one of path (a file, or a prefix ending in `*`) or literal, and why it is exempt. */
export type OwnedLiteralExemption = { path?: string; literal?: string; reason: string }

const OWNED_LITERAL_EXEMPTIONS: readonly OwnedLiteralExemption[] = [
  {
    path: 'orchestrator/src/setup/environment-name-migration.ts',
    reason: 'a rename migration must spell the legacy names it replaces',
  },
  {
    path: 'scripts/identity-*',
    reason: 'manifests restate owner values on purpose',
  },
  {
    path: 'hub/src/hosted-push-changes.ts',
    reason: 'revision-conflict is a push outcome kind, not the error code',
  },
  {
    path: 'hub/src/hosted-push-decision.ts',
    reason: 'revision-conflict is a push outcome kind, not the error code',
  },
  {
    path: 'orchestrator/src/setup/setup-planner.ts',
    reason: 'probe-agents and register-agents are setup action kinds',
  },
  {
    path: 'orchestrator/src/setup/setup-apply.ts',
    reason: 'probe-agents and register-agents are setup action kinds',
  },
  {
    path: 'orchestrator/src/ship-cleanup/ship-cleanup.ts',
    reason: 'landing-tree is a decision scope that shares text with a job name',
  },
  {
    path: 'orchestrator/src/ship-cleanup/ship-cleanup-decision.ts',
    reason: 'landing-tree is a decision scope that shares text with a job name',
  },
  {
    path: 'orchestrator/src/canon/canon-mirror.ts',
    reason: 'registry identifiers',
  },
  {
    path: 'orchestrator/src/lens/lens-built-ins.ts',
    reason: 'registry identifiers',
  },
  {
    path: 'orchestrator/src/refusal-override/refusal-override-policy.ts',
    reason: 'closed registry of overridable codes; importing the owner would be a cycle',
  },
  {
    path: 'orchestrator/src/monitor/monitor-gate-tooling.ts',
    reason: '(not recorded) is placeholder text for a command and a model',
  },
  {
    path: 'orchestrator/src/review/review-yield.ts',
    reason: '(not recorded) is placeholder text for a command and a model',
  },
  {
    path: 'scripts/*',
    reason: 'detection tooling quotes names to check them',
  },
]

function parse(source: OwnedLiteralSource): ts.SourceFile {
  return ts.createSourceFile(source.path, source.text, ts.ScriptTarget.Latest, true)
}

function stringValue(node: ts.Node | undefined): string | null {
  if (!node) return null
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isParenthesizedExpression(node)
  )
    return stringValue(node.expression)
  return null
}

function isExported(statement: ts.VariableStatement): boolean {
  return !!statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
}

/** The owner a declaration makes, if it is an UPPER_CASE string constant long enough to name a fact. */
function ownerOf(
  source: OwnedLiteralSource,
  declaration: ts.VariableDeclaration,
): { owner: OwnedLiteralOwner; node: ts.Node } | null {
  if (!ts.isIdentifier(declaration.name) || !OWNER_NAME.test(declaration.name.text)) return null
  const literal = stringValue(declaration.initializer)
  // A plain lowercase word names a concept, not a fact.
  if (literal === null || literal.length < MIN_LITERAL_LENGTH || /^[a-z]+$/.test(literal))
    return null
  return {
    owner: { name: declaration.name.text, path: source.path, literal },
    node: declaration.initializer as ts.Node,
  }
}

/** The exported UPPER_CASE string constants a file declares, with their initializer nodes. */
function declaredOwners(
  source: OwnedLiteralSource,
  file: ts.SourceFile,
): { owner: OwnedLiteralOwner; node: ts.Node }[] {
  const owners: { owner: OwnedLiteralOwner; node: ts.Node }[] = []
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement) || !isExported(statement)) continue
    if (!(statement.declarationList.flags & ts.NodeFlags.Const)) continue
    for (const declaration of statement.declarationList.declarations) {
      const owner = ownerOf(source, declaration)
      if (owner) owners.push(owner)
    }
  }
  return owners
}

/** One owner per literal: the first by path and position, so a duplicate owner is a finding. */
function collectOwners(sources: readonly OwnedLiteralSource[]) {
  const owners = new Map<string, { owner: OwnedLiteralOwner; node: ts.Node }>()
  for (const source of [...sources].sort((a, b) => a.path.localeCompare(b.path))) {
    if (!source.text.includes(OWNER_PREFILTER)) continue
    for (const declared of declaredOwners(source, parse(source))) {
      if (!owners.has(declared.owner.literal)) owners.set(declared.owner.literal, declared)
    }
  }
  return owners
}

function isModuleSpecifier(node: ts.Node): boolean {
  const parent = node.parent
  return (
    (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) &&
    parent.moduleSpecifier === node
  )
}

/** Every production literal that repeats an owner's literal outside the owner's own file. */
export function ownedLiteralFindings(
  sources: readonly OwnedLiteralSource[],
): OwnedLiteralFinding[] {
  const owners = collectOwners(sources)
  const literals = [...owners.keys()]
  const findings: OwnedLiteralFinding[] = []
  for (const source of sources) {
    if (!literals.some((literal) => source.text.includes(literal))) continue
    const file = parse(source)
    const visit = (node: ts.Node): void => {
      if (
        (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
        !isModuleSpecifier(node)
      ) {
        const declared = owners.get(node.text)
        if (declared && declared.owner.path !== source.path) {
          findings.push({
            path: source.path,
            line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
            literal: node.text,
            owner: declared.owner,
          })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(file)
  }
  return findings.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line)
}

function exempts(exemption: OwnedLiteralExemption, finding: OwnedLiteralFinding): boolean {
  if (exemption.literal !== undefined && exemption.literal === finding.literal) return true
  const path = exemption.path
  if (path === undefined) return false
  return path.endsWith('*') ? finding.path.startsWith(path.slice(0, -1)) : finding.path === path
}

/** The findings no exemption covers. */
export function unexemptedFindings(
  findings: readonly OwnedLiteralFinding[],
  exemptions: readonly OwnedLiteralExemption[] = OWNED_LITERAL_EXEMPTIONS,
): OwnedLiteralFinding[] {
  return findings.filter((finding) => !exemptions.some((e) => exempts(e, finding)))
}

function staleExemptions(
  findings: readonly OwnedLiteralFinding[],
  exemptions: readonly OwnedLiteralExemption[],
): string[] {
  return exemptions
    .filter((e) => !findings.some((finding) => exempts(e, finding)))
    .map(
      (e) =>
        `exemption for ${e.path ?? JSON.stringify(e.literal)} (${e.reason}) matches no finding; remove it from OWNED_LITERAL_EXEMPTIONS in scripts/check-owned-literals.ts`,
    )
}

/** Whether a file may import another: shared imports no concern, a concern only itself or shared. */
export function mayImport(fromPath: string, ownerPath: string): boolean {
  const from = fromPath.split('/')[0]
  const to = ownerPath.split('/')[0]
  if (from === 'scripts') return true
  if (from === 'shared') return to === 'shared'
  return from === to || to === 'shared'
}

function ownerText(owner: OwnedLiteralOwner): string {
  return `${owner.name} in ${owner.path}`
}

/** The baseline entries that equal a set of findings, in stable order. */
export function baselineFor(findings: readonly OwnedLiteralFinding[]): OwnedLiteralBaseline {
  const entries = new Map<string, OwnedLiteralBaselineEntry>()
  for (const finding of findings) {
    const key = `${finding.path}\0${finding.literal}`
    const entry = entries.get(key)
    if (entry) entry.count += 1
    else
      entries.set(key, {
        file: finding.path,
        literal: finding.literal,
        owner: ownerText(finding.owner),
        count: 1,
      })
  }
  return {
    entries: [...entries.values()].sort(
      (a, b) => a.file.localeCompare(b.file) || a.literal.localeCompare(b.literal),
    ),
  }
}

/** What the baseline cannot cover: a second spelling it does not list, or an entry nothing needs. */
export function ownedLiteralViolations(
  rawFindings: readonly OwnedLiteralFinding[],
  baseline: OwnedLiteralBaseline,
  exemptions: readonly OwnedLiteralExemption[] = OWNED_LITERAL_EXEMPTIONS,
): string[] {
  const findings = unexemptedFindings(rawFindings, exemptions)
  const allowed = new Map(baseline.entries.map((e) => [`${e.file}\0${e.literal}`, e.count]))
  const seen = new Map<string, number>()
  const violations: string[] = staleExemptions(rawFindings, exemptions)
  for (const finding of findings) {
    const key = `${finding.path}\0${finding.literal}`
    const count = (seen.get(key) ?? 0) + 1
    seen.set(key, count)
    if (count > (allowed.get(key) ?? 0)) {
      const where = `${finding.path}:${finding.line} spells ${JSON.stringify(finding.literal)}, which ${ownerText(finding.owner)} owns`
      violations.push(
        mayImport(finding.path, finding.owner.path)
          ? `${where}; import ${finding.owner.name} instead of repeating it`
          : `${where}; ${finding.path} may not import ${finding.owner.path}; move the constant to shared/ and import it from there`,
      )
    }
  }
  for (const entry of baseline.entries) {
    const count = seen.get(`${entry.file}\0${entry.literal}`) ?? 0
    if (count < entry.count) {
      violations.push(
        `${entry.file}: baseline lists ${entry.count} spelling(s) of ${JSON.stringify(entry.literal)} owned by ${entry.owner} but ${count} remain; the baseline only shrinks, so run bun scripts/check-owned-literals.ts ${WRITE_BASELINE_FLAG} to lower or remove this entry`,
      )
    }
  }
  return violations
}

/** Candidate entries the base revision did not allow: absent from it, or counted higher. */
export function baselineGrowth(
  candidate: OwnedLiteralBaseline,
  base: OwnedLiteralBaseline,
): string[] {
  const allowed = new Map(base.entries.map((e) => [`${e.file}\0${e.literal}`, e.count]))
  return candidate.entries
    .filter((e) => e.count > (allowed.get(`${e.file}\0${e.literal}`) ?? 0))
    .map(
      (e) =>
        `${e.file}: baseline entry for ${JSON.stringify(e.literal)} grew past the base revision (${allowed.get(`${e.file}\0${e.literal}`) ?? 'absent'} to ${e.count}); the baseline only shrinks, so import ${e.owner} instead of adding an entry`,
    )
}

/** Files this check adds to the shared production definition: support, generated and fixture code. */
function isScannedFile(path: string): boolean {
  const parts = path.split('/')
  return (
    /\.[cm]?tsx?$/.test(path) &&
    isProductionSourceFile(path) &&
    !/\.(?:fixture|stories|gen)\.tsx?$/.test(path) &&
    !path.endsWith('.d.ts') &&
    !/(?:^|\/)test-[^/]*\.tsx?$/.test(path) &&
    !parts.some(
      (part) =>
        ['node_modules', 'dist', 'fixtures', '__fixtures__', 'runs'].includes(part) ||
        part.startsWith('.'),
    )
  )
}

/** Discover the scanned production sources under a root: the one difference from the shared walk is isScannedFile's extra exclusions. */
export function discoverSources(
  base: string,
  roots: readonly string[] = SCAN_ROOTS,
): OwnedLiteralSource[] {
  return sourceFiles(base, roots, isScannedFile).map((path) => ({
    path,
    text: readFileSync(join(base, path), 'utf8'),
  }))
}

function baseBaseline(argv: string[]): OwnedLiteralBaseline | null {
  const base = argv.find((argument) => argument.startsWith('--base='))?.slice(7)
  if (!base) return null
  const commit = gitAt(root, ['rev-parse', '--verify', `${base}^{commit}`])
  if (commit.code !== 0) throw new Error(`check-owned-literals: cannot resolve base ${base}`)
  const revision = `${commit.stdout.trim()}:${BASELINE_RELATIVE_PATH}`
  if (gitAt(root, ['cat-file', '-e', revision]).code !== 0) return null
  const shown = gitAt(root, ['show', revision])
  if (shown.code !== 0) throw new Error(`check-owned-literals: cannot read ${revision}`)
  return JSON.parse(shown.stdout) as OwnedLiteralBaseline
}

if (import.meta.main) {
  const started = performance.now()
  const argv = process.argv.slice(2)
  const findings = ownedLiteralFindings(discoverSources(root))
  if (argv.includes(WRITE_BASELINE_FLAG)) {
    const written = baselineFor(unexemptedFindings(findings))
    writeFileSync(BASELINE_PATH, `${JSON.stringify(written, null, 2)}\n`)
    console.log(
      `owned-literals   wrote ${written.entries.length} entries to ${BASELINE_RELATIVE_PATH}`,
    )
  } else {
    checkAgainstBaseline(findings, argv, started)
  }
}

function checkAgainstBaseline(findings: OwnedLiteralFinding[], argv: string[], started: number) {
  const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as OwnedLiteralBaseline
  const violations = ownedLiteralViolations(findings, baseline)
  const base = baseBaseline(argv)
  if (base) violations.push(...baselineGrowth(baseline, base))
  const elapsed = Math.round(performance.now() - started)
  for (const violation of violations) console.error(violation)
  if (violations.length) process.exit(1)
  console.log(
    `owned-literals   ${unexemptedFindings(findings).length} second spelling(s), all baselined (${baseline.entries.length} entries), in ${elapsed} ms; ${base ? 'baseline checked against the base revision' : 'no base baseline to compare, growth not checked'}`,
  )
}
