// This guard recognizes literal argv at production git call sites, including git-prefixed spawns.
// Before the subcommand it skips -C/-c pairs plus --git-dir=, --work-tree=, and --no-pager.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'
import { PLATFORM_NAME } from '../shared/brand.ts'
import { type CheckVerdict, finishCheck } from '../shared/check-execution.ts'
import { enclosingFunctionName, sourceFiles } from './source-analysis.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const SOURCE_ROOTS = ['orchestrator/src', 'hub/src', 'shared'] as const
const MOVER_MODULE = 'orchestrator/src/database/machine-update.ts'
const MOVER_ADAPTER = 'orchestrator/src/database/machine-update-mover.ts'

type AdmittedMove = {
  file: string
  functionName: string
  command: string
  reason: string
}

const ADMITTED_NON_MAIN_MOVES: readonly AdmittedMove[] = [
  {
    file: 'orchestrator/src/recipe/tree-refresh.ts',
    functionName: 'fastForwardTree',
    command: 'merge --ff-only',
    reason: `fastForwardTree moves either a non-main worktree or a registered main checkout that is not the running ${PLATFORM_NAME} installation`,
  },
  {
    file: 'orchestrator/src/release/release-required.ts',
    functionName: 'moveNonInstallationMainCheckout',
    command: 'merge --ff-only',
    reason: `moves a registered main checkout that is not the running ${PLATFORM_NAME} installation, which has no store to migrate`,
  },
  {
    file: 'orchestrator/src/release/release-checkout.ts',
    functionName: 'fastForwardReleaseBranch',
    command: 'merge --ff-only',
    reason: `runs under the release lock only when the rung differs from settings.trunk, and the restore wrapper returns the checkout to trunk; the running ${PLATFORM_NAME} installation has no different-branch rung`,
  },
  {
    file: 'orchestrator/src/release/release-checkout.ts',
    functionName: 'withReleaseCheckout',
    command: 'switch',
    reason: `switches to a different-branch rung under the release lock only when the rung differs from settings.trunk; the restore wrapper returns the checkout to trunk, and the running ${PLATFORM_NAME} installation has no different-branch rung`,
  },
  {
    file: 'orchestrator/src/release/release-checkout.ts',
    functionName: 'withReleaseCheckout',
    command: 'switch',
    reason: `restores the checkout to settings.trunk under the release lock after a different-branch rung; the running ${PLATFORM_NAME} installation has no different-branch rung`,
  },
  {
    file: 'orchestrator/src/run/run-resume-claim.ts',
    functionName: 'restoreResumeIfNeeded',
    command: 'reset --hard',
    reason: 'restoreResumeIfNeeded targets only a freshly created run tree',
  },
  {
    file: 'orchestrator/src/lifecycle/change-tree-ports.ts',
    functionName: 'reattachChangeTree',
    command: 'switch',
    reason:
      'reattaches only an owned locked change worktree at the branch tip under the worktree creation lock',
  },
  {
    file: 'orchestrator/src/run/chain-tree-service.ts',
    functionName: 'prepareChainTreeAttachment',
    command: 'switch',
    reason:
      'switches only a chain-recorded disposable run worktree while holding its artifact lease and the worktree creation lock',
  },
]

export type BranchMoveCall = {
  file: string
  line: number
  functionName: string | null
  command: string
}

export type UnresolvedGitCall = {
  file: string
  line: number
  reason: string
  /** The function that contains the call, or null at module level. */
  functionName: string | null
  shape: UnreadableShape
}

type UnreadableShape =
  | 'anonymous runner'
  | 'rest-parameter runner'
  | 'helper-built argv'
  | 'callback wrapper'
  | 'non-literal subcommand'
  | 'other'

/** What kind of argument the runner caller passes where the argv should be. */
function callerShape(argument: ts.Expression | undefined): UnreadableShape {
  if (!argument || ts.isSpreadElement(argument)) return 'rest-parameter runner'
  if (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) {
    return 'rest-parameter runner'
  }
  if (ts.isCallExpression(argument)) return 'helper-built argv'
  return ts.isIdentifier(argument) ? 'callback wrapper' : 'other'
}

const GIT_LEADS = new Set(['pull', 'switch', 'merge', 'reset', '-C', '-c', '--no-pager'])

function productionTypeScript(path: string): boolean {
  return path.endsWith('.ts') && !path.endsWith('.test.ts') && !path.endsWith('.fixture.ts')
}

function localConstInitializer(name: ts.Identifier): ts.Expression | null {
  for (let scope: ts.Node | undefined = name.parent; scope; scope = scope.parent) {
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue
    const declared = scope.statements
      .filter(ts.isVariableStatement)
      .flatMap((statement) => [...statement.declarationList.declarations])
      .find(
        (declaration) =>
          ts.isIdentifier(declaration.name) &&
          declaration.name.text === name.text &&
          declaration.initializer,
      )
    if (declared?.initializer) return declared.initializer
  }
  return null
}

/** The array a spread names when it is a local const array or a helper called with one array literal. */
function spreadArray(expression: ts.Expression, hops = 0): ts.ArrayLiteralExpression | null {
  if (ts.isArrayLiteralExpression(expression)) return expression
  if (ts.isCallExpression(expression)) {
    const first = expression.arguments[0]
    return first && ts.isArrayLiteralExpression(first) ? first : null
  }
  if (!ts.isIdentifier(expression) || hops > 3) return null
  const initializer = localConstInitializer(expression)
  return initializer ? spreadArray(initializer, hops + 1) : null
}

function flattenArgv(elements: readonly ts.Expression[], depth = 0): Array<string | null> {
  return elements.flatMap((element): Array<string | null> => {
    if (ts.isStringLiteral(element) || ts.isNoSubstitutionTemplateLiteral(element)) {
      return [element.text]
    }
    const spread = ts.isSpreadElement(element) && depth < 4 ? spreadArray(element.expression) : null
    return spread ? flattenArgv(spread.elements, depth + 1) : [null]
  })
}

function literalArgv(node: ts.CallExpression): Array<string | null> | null {
  const first = node.arguments[0]
  if (!first || !ts.isArrayLiteralExpression(first)) return null
  return flattenArgv(first.elements)
}

function commandOffset(argv: readonly (string | null)[]): number {
  let offset = argv[0] === 'git' ? 1 : 0
  while (offset < argv.length) {
    const option = argv[offset]
    if ((option === '-C' || option === '-c') && offset + 1 < argv.length) {
      offset += 2
      continue
    }
    if (
      option === '--no-pager' ||
      option?.startsWith('--git-dir=') ||
      option?.startsWith('--work-tree=')
    ) {
      offset++
      continue
    }
    break
  }
  return offset
}

type Runner = { name: string | null; index: number }

/** The nearest enclosing function, or the nearest one that declares `parameter` when it is named. */
function enclosingFunction(node: ts.Node, parameter?: string): ts.FunctionLikeDeclaration | null {
  for (let current: ts.Node | undefined = node; current; current = current.parent) {
    if (!ts.isFunctionLike(current) || ts.isTypeNode(current)) continue
    const declares =
      parameter === undefined ||
      current.parameters.some((one) => ts.isIdentifier(one.name) && one.name.text === parameter)
    if (declares) return current as ts.FunctionLikeDeclaration
  }
  return null
}

function runnerName(fn: ts.FunctionLikeDeclaration): string | null {
  if (fn.name && ts.isIdentifier(fn.name)) return fn.name.text
  const parent = fn.parent
  return ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) ? parent.name.text : null
}

/**
 * A runner builds its argv as `['git', ...options, ...parameter]`: its last element spreads one of
 * its own parameters and every earlier spread names a local const of options. The callers' argument
 * at that parameter position carries the subcommand and is judged instead.
 */
function runnerOf(first: ts.ArrayLiteralExpression): Runner | null {
  const last = first.elements.at(-1)
  const lead = first.elements[0]
  const spreadName =
    last && ts.isSpreadElement(last) && ts.isIdentifier(last.expression)
      ? last.expression.text
      : undefined
  const fn = enclosingFunction(first, spreadName)
  if (!lead || !ts.isStringLiteral(lead) || lead.text !== 'git') return null
  if (!fn || !last || !ts.isSpreadElement(last) || !ts.isIdentifier(last.expression)) return null
  const name = last.expression.text
  const index = fn.parameters.findIndex(
    (parameter) => ts.isIdentifier(parameter.name) && parameter.name.text === name,
  )
  const prefixReadable = first.elements
    .slice(0, -1)
    .every(
      (element) =>
        !ts.isSpreadElement(element) ||
        (ts.isIdentifier(element.expression) &&
          !fn.parameters.some(
            (parameter) => parameter.name.getText() === element.expression.getText(),
          ) &&
          localConstInitializer(element.expression) !== null),
    )
  return index >= 0 && prefixReadable ? { name: runnerName(fn), index } : null
}

/** Why a git-shaped argv cannot be judged: a non-literal subcommand or an unresolvable reset or merge flag. */
function unresolvedArgv(argv: readonly (string | null)[]): string | null {
  if (!argv.includes(null)) return null
  if (argv[0] !== 'git' && !GIT_LEADS.has(argv[0] ?? '')) return null
  const command = argv.slice(commandOffset(argv))
  if (command.length === 0) return null
  if (command[0] === null) return 'the git subcommand is not a string literal'
  if ((command[0] === 'reset' || command[0] === 'merge') && command.includes(null)) {
    return branchMove(argv) === null
      ? `the ${command[0]} flags include a non-literal element, so --hard, --keep or --ff-only cannot be ruled out`
      : null
  }
  return null
}

function nonLiteralReason(
  first: ts.Expression | undefined,
  argv: readonly (string | null)[] | null,
  command: string | null,
): string | null {
  if (command || !argv || !first || !ts.isArrayLiteralExpression(first)) return null
  return runnerOf(first) ? null : unresolvedArgv(argv)
}

function branchMove(argv: readonly (string | null)[]): string | null {
  const command = argv.slice(commandOffset(argv))
  if (command[0] === 'pull') return 'pull'
  if (command[0] === 'switch') return 'switch'
  if (command[0] === 'merge' && command.includes('--ff-only')) return 'merge --ff-only'
  if (command[0] === 'reset' && command.includes('--hard')) return 'reset --hard'
  if (command[0] === 'reset' && command.includes('--keep')) return 'reset --keep'
  return null
}

function lineOf(file: ts.SourceFile, node: ts.Node): number {
  return file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1
}

/** Why a runner caller's argument cannot be judged, or the move it names. */
function judgeCallerArgument(argument: ts.Expression | undefined): {
  command: string | null
  reason: string | null
} {
  if (!argument || !ts.isArrayLiteralExpression(argument)) {
    return {
      command: null,
      reason: 'a git runner is called with an argv that is not an array literal',
    }
  }
  const argv = flattenArgv(argument.elements)
  const command = branchMove(argv)
  if (command) return { command, reason: null }
  if (argv[0] === null)
    return { command: null, reason: 'the git subcommand is not a string literal' }
  const flagged = (argv[0] === 'reset' || argv[0] === 'merge') && argv.includes(null)
  return {
    command: null,
    reason: flagged ? `the ${argv[0]} flags include a non-literal element` : null,
  }
}

/** A call argument that is one of the enclosing function's own parameters makes that function a runner too. */
function forwardedRunner(
  call: ts.CallExpression,
  argument: ts.Expression | undefined,
): Runner | null {
  if (!argument || !ts.isIdentifier(argument)) return null
  const fn = enclosingFunction(call, argument.text)
  const index = fn
    ? fn.parameters.findIndex(
        (parameter) => ts.isIdentifier(parameter.name) && parameter.name.text === argument.text,
      )
    : -1
  return fn && index >= 0 ? { name: runnerName(fn), index } : null
}

function recordCallerJudgment(
  file: ts.SourceFile,
  call: ts.CallExpression,
  argument: ts.Expression | undefined,
  findings: BranchMoveCall[],
  unresolved: UnresolvedGitCall[],
): void {
  const path = file.fileName
  const result = judgeCallerArgument(argument)
  const line = lineOf(file, call)
  if (result.reason && !unresolved.some((one) => one.file === path && one.line === line)) {
    unresolved.push({
      file: path,
      line,
      reason: result.reason,
      functionName: enclosingFunctionName(call),
      shape:
        argument && ts.isArrayLiteralExpression(argument)
          ? 'non-literal subcommand'
          : callerShape(argument),
    })
  }
  // A caller whose argv is the first argument was already judged by the direct scan.
  const seen = findings.some((one) => one.file === path && one.line === line)
  if (result.command && !seen) {
    findings.push({
      file: path,
      line,
      functionName: enclosingFunctionName(call),
      command: result.command,
    })
  }
}

/** Register the enclosing function as a runner when the call forwards its own parameter; true when it grew the set. */
function growRunners(
  runners: Map<string, number>,
  call: ts.CallExpression,
  argument: ts.Expression | undefined,
): boolean {
  const forwarded = forwardedRunner(call, argument)
  if (!forwarded?.name || runners.get(forwarded.name) === forwarded.index) return false
  runners.set(forwarded.name, forwarded.index)
  return true
}

function judgeRunnerCalls(
  file: ts.SourceFile,
  calls: readonly ts.CallExpression[],
  runners: Map<string, number>,
  findings: BranchMoveCall[],
  unresolved: UnresolvedGitCall[],
): void {
  const judged = new Set<ts.CallExpression>()
  for (let round = 0, grew = true; grew && round < 6; round++) {
    grew = false
    for (const call of calls) {
      const index = ts.isIdentifier(call.expression) ? runners.get(call.expression.text) : undefined
      if (index === undefined || judged.has(call)) continue
      judged.add(call)
      const argument = call.arguments[index]
      if (forwardedRunner(call, argument)?.name) {
        grew = growRunners(runners, call, argument) || grew
      } else {
        recordCallerJudgment(file, call, argument, findings, unresolved)
      }
    }
  }
}

/** The direct call's unreadable argv, when it neither names a move nor is a named runner. */
function directUnresolved(
  file: ts.SourceFile,
  node: ts.CallExpression,
  runner: Runner | null,
  argv: readonly (string | null)[] | null,
  command: string | null,
): UnresolvedGitCall | null {
  if (runner?.name) return null
  const reason = runner
    ? 'the git runner is anonymous, so its callers cannot be read'
    : nonLiteralReason(node.arguments[0], argv, command)
  if (!reason) return null
  return {
    file: file.fileName,
    line: lineOf(file, node),
    reason,
    functionName: enclosingFunctionName(node),
    shape: runner ? 'anonymous runner' : 'non-literal subcommand',
  }
}

/** Find direct calls through the production git adapters that can move a branch, and those it cannot read. */
export function branchMoveCalls(files: Readonly<Record<string, string>>): {
  moves: BranchMoveCall[]
  unresolved: UnresolvedGitCall[]
} {
  const findings: BranchMoveCall[] = []
  const unresolved: UnresolvedGitCall[] = []
  for (const [path, source] of Object.entries(files).sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    if (!productionTypeScript(path)) continue
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const runners = new Map<string, number>()
    const calls: ts.CallExpression[] = []
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        calls.push(node)
        const argv = literalArgv(node)
        const command = argv ? branchMove(argv) : null
        const first = node.arguments[0]
        const runner = first && ts.isArrayLiteralExpression(first) ? runnerOf(first) : null
        if (runner?.name) runners.set(runner.name, runner.index)
        const direct = directUnresolved(file, node, runner, argv, command)
        if (direct) unresolved.push(direct)
        if (command) {
          findings.push({
            file: path,
            line: lineOf(file, node),
            functionName: enclosingFunctionName(node),
            command,
          })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(file)
    judgeRunnerCalls(file, calls, runners, findings, unresolved)
  }
  return { moves: findings, unresolved }
}

export function mainCheckoutMoveViolations(findings: readonly BranchMoveCall[]): string[] {
  const admittedIndexes = new Set<number>()
  return findings.flatMap((finding) => {
    if (finding.file === MOVER_MODULE) return []
    const admittedIndex = ADMITTED_NON_MAIN_MOVES.findIndex(
      (entry, index) =>
        !admittedIndexes.has(index) &&
        entry.file === finding.file &&
        entry.functionName === finding.functionName &&
        entry.command === finding.command,
    )
    if (admittedIndex >= 0) {
      admittedIndexes.add(admittedIndex)
      return []
    }
    const remedy = finding.file.startsWith('orchestrator/src/')
      ? `route it through moveRegisteredMainCheckout in ${MOVER_ADAPTER}, which runs machine update`
      : `move the call into the orchestrator mover ${MOVER_ADAPTER}, or remove it`
    return [
      `${finding.file}:${finding.line}: ${finding.command} may move a registered main checkout; ${remedy}`,
    ]
  })
}

/** A baselined unreadable git call, named by where it lives rather than by line so unrelated edits do not move it. */
export type UnreadableSite = {
  file: string
  function: string
  shape: string
  ordinal: number
  /** Informational only; never compared. */
  line: number
  reason: string
}

/** Each unreadable call in file and line order with the key naming it: file, function, shape and ordinal. */
function keyedUnreadable(
  unresolved: readonly UnresolvedGitCall[],
): { call: UnresolvedGitCall; key: string }[] {
  const seen = new Map<string, number>()
  return [...unresolved]
    .sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line)
    .map((call) => {
      const base = `${call.file}#${call.functionName ?? 'module'}:${call.shape}`
      const ordinal = (seen.get(base) ?? 0) + 1
      seen.set(base, ordinal)
      return { call, key: `${base}:${ordinal}` }
    })
}

const siteKey = (entry: UnreadableSite) =>
  `${entry.file}#${entry.function}:${entry.shape}:${entry.ordinal}`

/** Split unreadable git calls into those the baseline names, those it does not, and baseline entries whose function no longer holds one. */
export function unreadableAgainstBaseline(
  unresolved: readonly UnresolvedGitCall[],
  baseline: readonly UnreadableSite[],
): { fresh: UnresolvedGitCall[]; stale: string[]; baselined: number } {
  const named = new Set(baseline.map(siteKey))
  const keyed = keyedUnreadable(unresolved)
  const found = new Set(keyed.map(({ key }) => key))
  const fresh = keyed.filter(({ key }) => !named.has(key)).map(({ call }) => call)
  return {
    fresh,
    stale: [...named].filter((key) => !found.has(key)),
    baselined: keyed.length - fresh.length,
  }
}

const BASELINE_FILE = 'scripts/quality/main-checkout-unreadable-git.json'

/** The check's conclusion: refuted by a move or a stale baseline entry, unchecked by a new unreadable call, or proved. */
export function mainCheckoutVerdict(
  scanned: { moves: readonly BranchMoveCall[]; unresolved: readonly UnresolvedGitCall[] },
  baseline: readonly UnreadableSite[],
): CheckVerdict {
  const violations = mainCheckoutMoveViolations(scanned.moves)
  if (violations.length) return { exit: 1, message: violations.join('\n') }
  const { fresh, stale, baselined } = unreadableAgainstBaseline(scanned.unresolved, baseline)
  if (stale.length) {
    return {
      exit: 1,
      message: stale
        .map(
          (site) =>
            `${site}: ${BASELINE_FILE} names a git call that no longer exists or moved; remove or update the entry`,
        )
        .join('\n'),
    }
  }
  const first = fresh[0]
  if (first) {
    return {
      exit: 77,
      message: `${fresh.length} git call(s) not in ${BASELINE_FILE} have an argv this check cannot read, first ${first.file}:${first.line} (${first.reason}); pass a literal argv array`,
    }
  }
  return {
    exit: 0,
    message: `check-main-checkout-moves: ok (${ADMITTED_NON_MAIN_MOVES.length} named non-main moves, ${baselined} baselined unreadable git calls)`,
  }
}

if (import.meta.main) {
  const files = Object.fromEntries(
    sourceFiles(ROOT, SOURCE_ROOTS, productionTypeScript).map((path) => [
      path,
      readFileSync(resolve(ROOT, path), 'utf8'),
    ]),
  )
  const baseline = JSON.parse(readFileSync(resolve(ROOT, BASELINE_FILE), 'utf8')) as {
    sites: UnreadableSite[]
  }
  finishCheck(mainCheckoutVerdict(branchMoveCalls(files), baseline.sites))
}
