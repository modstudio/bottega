import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'

const started = performance.now()
const root = fileURLToPath(new URL('..', import.meta.url))
const sourceRoots = ['scripts', 'orchestrator/src', 'shared', 'hub', 'cli', 'retrieval']
const allowedSites = new Map([
  ['orchestrator/src/recipe/tracked-worktree-add.ts', 'buildTrackedWorktreeAddArgv'],
  ['orchestrator/src/sandbox/confinement-filesystem-probe.ts', 'initializeProbeGitFixture'],
])
const remedy =
  'use buildTrackedWorktreeAddArgv through the change, release, or evaluation checkout path'

type GitWorktreeAddLiteral = { file: string; line: number }
type GitWorktreeAddSiteScan = {
  findings: GitWorktreeAddLiteral[]
  filesScanned: number
  exemptSites: number
}

function productionTypeScript(path: string): boolean {
  return path.endsWith('.ts') && !path.endsWith('.test.ts')
}

function sourceFiles(): string[] {
  const files: string[] = []
  const collect = (directory: string) => {
    if (!existsSync(directory)) return
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') collect(absolute)
      } else if (entry.isFile()) files.push(relative(root, absolute))
    }
  }
  for (const directory of sourceRoots) collect(join(root, directory))
  return files.filter(productionTypeScript).sort()
}

function allowedSite(node: ts.Node, path: string): boolean {
  const allowedFunction = allowedSites.get(path)
  if (!allowedFunction) return false
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
    if (ts.isFunctionDeclaration(current)) return current.name?.text === allowedFunction
  }
  return false
}

function isGitWorktreeAddArray(node: ts.ArrayLiteralExpression): boolean {
  return node.elements.some((element, index) => {
    const next = node.elements[index + 1]
    if (!ts.isStringLiteralLike(element) || element.text !== 'worktree') return false
    if (!next || !ts.isStringLiteralLike(next) || next.text !== 'add') return false
    if (index === 0) return true
    return node.elements
      .slice(0, index)
      .some((earlier) => ts.isStringLiteralLike(earlier) && earlier.text === 'git')
  })
}

/** Find git worktree add argument arrays outside the allowed creation sites. */
export function scanGitWorktreeAddSites(
  files: Readonly<Record<string, string>>,
): GitWorktreeAddSiteScan {
  const findings: GitWorktreeAddLiteral[] = []
  let filesScanned = 0
  let exemptSites = 0
  for (const [path, source] of Object.entries(files).sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    if (!productionTypeScript(path)) continue
    filesScanned++
    if (!source.includes('worktree') || !source.includes('add')) continue
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const visit = (node: ts.Node): void => {
      if (ts.isArrayLiteralExpression(node) && isGitWorktreeAddArray(node)) {
        if (allowedSite(node, path)) exemptSites++
        else {
          findings.push({
            file: path,
            line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
          })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(file)
  }
  return { findings, filesScanned, exemptSites }
}

export function checkGitWorktreeAddSites(
  files: Readonly<Record<string, string>>,
  reporter: Pick<Console, 'error' | 'log'> = console,
): boolean {
  const scan = scanGitWorktreeAddSites(files)
  for (const finding of scan.findings) {
    reporter.error(`${finding.file}:${finding.line}: raw git worktree add; ${remedy}`)
  }
  if (scan.findings.length) return false
  reporter.log(
    `git worktree add-site scan: ${scan.filesScanned} files scanned, ${scan.exemptSites} allowed sites (${(performance.now() - started).toFixed(1)}ms)`,
  )
  return true
}

if (import.meta.main) {
  const files = Object.fromEntries(
    sourceFiles().map((path) => [path, readFileSync(join(root, path), 'utf8')]),
  )
  if (!checkGitWorktreeAddSites(files)) process.exit(1)
}
