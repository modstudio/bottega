import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'
import { sourceFiles } from './source-analysis.ts'

const started = performance.now()
const root = fileURLToPath(new URL('..', import.meta.url))
const sourceRoots = [
  'scripts',
  'orchestrator/src',
  'shared',
  'hub',
  'cli',
  'retrieval',
  'ops',
  'local-stack',
]
const removalService = 'orchestrator/src/worktree/worktree-directory-removal.ts'
const remedy = 'use removeWorktreeDirectory in worktree-directory-removal.ts'

type WorktreeRemoveLiteral = { file: string; line: number }
type WorktreeRemoveSiteScan = {
  findings: WorktreeRemoveLiteral[]
  filesScanned: number
  exemptSites: number
}

function productionTypeScript(path: string): boolean {
  return (
    /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path) && !path.split('/').includes('node_modules')
  )
}

function isWorktreeRemoveArray(node: ts.ArrayLiteralExpression): boolean {
  const args = node.elements.map((element) =>
    ts.isStringLiteralLike(element) ? element.text : null,
  )
  return args.some(
    (arg, index) =>
      arg === 'worktree' &&
      args[index + 1] === 'remove' &&
      (index === 0 || args.slice(0, index).includes('git') || args[0]?.startsWith('-')),
  )
}

/** Find Git worktree removal argument arrays outside the directory removal service. */
function scanWorktreeRemoveSites(files: Readonly<Record<string, string>>): WorktreeRemoveSiteScan {
  const findings: WorktreeRemoveLiteral[] = []
  let filesScanned = 0
  let exemptSites = 0
  for (const [path, source] of Object.entries(files).sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    if (!productionTypeScript(path)) continue
    filesScanned++
    if (!source.includes('worktree') || !source.includes('remove')) continue
    const file = ts.createSourceFile(
      path,
      source,
      ts.ScriptTarget.Latest,
      true,
      path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    )
    const visit = (node: ts.Node): void => {
      if (ts.isArrayLiteralExpression(node) && isWorktreeRemoveArray(node)) {
        if (path === removalService) exemptSites++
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

export function checkWorktreeRemoveSites(
  files: Readonly<Record<string, string>>,
  reporter: Pick<Console, 'error' | 'log'> = console,
): boolean {
  const scan = scanWorktreeRemoveSites(files)
  for (const finding of scan.findings) {
    reporter.error(`${finding.file}:${finding.line}: raw git worktree remove; ${remedy}`)
  }
  if (scan.findings.length) return false
  reporter.log(
    `git worktree remove-site scan: ${scan.filesScanned} files scanned, ${scan.exemptSites} exempt removal service sites (${(performance.now() - started).toFixed(1)}ms)`,
  )
  return true
}

if (import.meta.main) {
  const files = Object.fromEntries(
    sourceFiles(root, sourceRoots, productionTypeScript).map((path) => [
      path,
      readFileSync(join(root, path), 'utf8'),
    ]),
  )
  if (!checkWorktreeRemoveSites(files)) process.exit(1)
}
