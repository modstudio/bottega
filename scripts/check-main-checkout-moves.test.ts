import { expect, test } from 'bun:test'
import {
  branchMoveCalls,
  mainCheckoutMoveViolations,
  mainCheckoutVerdict,
  type UnreadableSite,
  unreadableAgainstBaseline,
} from './check-main-checkout-moves.ts'

test('refuses branch-moving git calls outside the mover and named non-main call sites', () => {
  const { moves: findings } = branchMoveCalls({
    'orchestrator/src/database/machine-update.ts':
      "function update() { git(['pull', '--ff-only', 'origin', branch], cwd) }",
    'orchestrator/src/recipe/tree-refresh.ts':
      "function fastForwardTree() { git(['merge', '--ff-only', commit], cwd) }",
    'orchestrator/src/run/run-resume-claim.ts':
      "function restoreResumeIfNeeded() { git(['reset', '--hard', tip], cwd) }",
    'orchestrator/src/release/release-required.ts':
      "function moveNonInstallationMainCheckout() { git(['merge', '--ff-only', remote], cwd) }",
    'hub/src/unsafe.ts': "function moveMainCheckout() { git(['pull'], cwd) }",
    'shared/unsafe.ts': "function moveMainCheckout() { git(['merge', '--ff-only'], cwd) }",
    'orchestrator/src/spawn.ts':
      "function moveMainCheckout() { spawn(['git', '-C', cwd, 'reset', '--hard', tip]) }",
    'orchestrator/src/keep-reset.ts':
      "function moveMainCheckout() { git(['reset', '--keep', tip], cwd) }",
    'orchestrator/src/configured-spawn.ts':
      "function moveMainCheckout() { spawn(['git', '-c', 'x=y', 'pull']) }",
    'orchestrator/src/configured-adapter.ts':
      "function moveMainCheckout() { git(['-c', 'x=y', 'merge', '--ff-only', remote], cwd) }",
  })

  expect(mainCheckoutMoveViolations(findings)).toEqual([
    'hub/src/unsafe.ts:1: pull may move a registered main checkout; move the call into the orchestrator mover orchestrator/src/database/machine-update-mover.ts, or remove it',
    'orchestrator/src/configured-adapter.ts:1: merge --ff-only may move a registered main checkout; route it through moveRegisteredMainCheckout in orchestrator/src/database/machine-update-mover.ts, which runs machine update',
    'orchestrator/src/configured-spawn.ts:1: pull may move a registered main checkout; route it through moveRegisteredMainCheckout in orchestrator/src/database/machine-update-mover.ts, which runs machine update',
    'orchestrator/src/keep-reset.ts:1: reset --keep may move a registered main checkout; route it through moveRegisteredMainCheckout in orchestrator/src/database/machine-update-mover.ts, which runs machine update',
    'orchestrator/src/spawn.ts:1: reset --hard may move a registered main checkout; route it through moveRegisteredMainCheckout in orchestrator/src/database/machine-update-mover.ts, which runs machine update',
    'shared/unsafe.ts:1: merge --ff-only may move a registered main checkout; move the call into the orchestrator mover orchestrator/src/database/machine-update-mover.ts, or remove it',
  ])
})

test('does not exempt another move merely because it shares an admitted file', () => {
  const { moves: findings } = branchMoveCalls({
    'orchestrator/src/recipe/tree-refresh.ts':
      "function refreshMainCheckout() { git(['merge', '--ff-only', commit], cwd) }",
  })

  expect(mainCheckoutMoveViolations(findings)).toEqual([
    'orchestrator/src/recipe/tree-refresh.ts:1: merge --ff-only may move a registered main checkout; route it through moveRegisteredMainCheckout in orchestrator/src/database/machine-update-mover.ts, which runs machine update',
  ])
})

test('reports a git argv it cannot read as unresolved, never as no finding', () => {
  const { moves, unresolved } = branchMoveCalls({
    'orchestrator/src/variable.ts': "function a() { spawn(['git', subcommand, ref]) }",
    'orchestrator/src/spread.ts': "function b() { spawn(['git', ...args]) }",
    'orchestrator/src/reset.ts': "function c() { git(['reset', mode, tip], cwd) }",
    'orchestrator/src/template.ts': "function d() { spawn(['git', `reset`, `--$" + '{mode}`]) }',
    'orchestrator/src/merge.ts': "function e() { git(['merge', flag], cwd) }",
  })

  expect(moves).toEqual([])
  expect(
    unresolved.map(({ file, reason }) => [file, reason.split(' ').slice(0, 3).join(' ')]),
  ).toEqual([
    ['orchestrator/src/merge.ts', 'the merge flags'],
    ['orchestrator/src/reset.ts', 'the reset flags'],
    ['orchestrator/src/spread.ts', 'the git subcommand'],
    ['orchestrator/src/template.ts', 'the reset flags'],
    ['orchestrator/src/variable.ts', 'the git subcommand'],
  ])
})

test('leaves a resolved move, a resolved non-move and a non-git array alone', () => {
  const { moves, unresolved } = branchMoveCalls({
    'orchestrator/src/known.ts': "function a() { git(['reset', '--hard', tip], cwd) }",
    'orchestrator/src/status.ts': "function b() { spawn(['git', 'status', path]) }",
    'orchestrator/src/other.ts': 'function c() { run([binary, argument]) }',
    'orchestrator/src/forward.ts': "function d(...args: string[]) { spawn(['git', ...args]) }",
    'orchestrator/src/local.ts':
      "function e() { const args = ['reset', '--hard', tip]; spawn(['git', ...args]) }",
  })

  expect(moves.map(({ file }) => file)).toEqual([
    'orchestrator/src/known.ts',
    'orchestrator/src/local.ts',
  ])
  expect(unresolved).toEqual([])
})

test('reads the literal argv each caller passes to a runner that spreads its own parameter', () => {
  const runner =
    "function git(cwd: string, args: string[]) { const prefix = ['-C', cwd]; return spawn(['git', ...prefix, ...args]) }\n"
  const { moves, unresolved } = branchMoveCalls({
    'orchestrator/src/clean.ts': `${runner}function a() { git(cwd, ['status']); git(cwd, ['rev-parse', 'HEAD']) }`,
    'orchestrator/src/moving.ts': `${runner}function b() { git(cwd, ['switch', 'main']) }`,
  })

  expect(unresolved).toEqual([])
  expect(moves.map(({ file, command }) => [file, command])).toEqual([
    ['orchestrator/src/moving.ts', 'switch'],
  ])
})

test('reports a runner caller whose argv is not an array literal', () => {
  const { unresolved } = branchMoveCalls({
    'orchestrator/src/dynamic.ts':
      "function git(cwd: string, args: string[]) { return spawn(['git', ...args]) }\nfunction a() { git(cwd, build()) }",
  })

  expect(unresolved).toEqual([
    {
      file: 'orchestrator/src/dynamic.ts',
      line: 2,
      reason: 'a git runner is called with an argv that is not an array literal',
      functionName: 'a',
      shape: 'helper-built argv',
    },
  ])
})

test('follows a wrapper that forwards its own parameter to the runner', () => {
  const { moves, unresolved } = branchMoveCalls({
    'orchestrator/src/wrapped.ts':
      "function run(args: string[]) { return spawn(['git', ...args]) }\nfunction git(args: string[]) { return run(args) }\nfunction a() { git(['pull']) }",
  })

  expect(unresolved).toEqual([])
  expect(moves.map(({ command }) => command)).toEqual(['pull'])
})

test('does not read a runner whose spread is not a parameter', () => {
  const { unresolved } = branchMoveCalls({
    'orchestrator/src/local-spread.ts':
      "function git(cwd: string) { const args = build(); return spawn(['git', ...args]) }",
  })

  expect(unresolved.map(({ reason }) => reason)).toEqual([
    'the git subcommand is not a string literal',
  ])
})

const wrapper = "function wrap(args: string[]) { return spawn(['git', ...args]) }\n"
const unreadable = (blank = '') => `${blank}${wrapper}function caller() { return wrap(build()) }`

const entry = (over: Partial<UnreadableSite> = {}): UnreadableSite => ({
  file: 'orchestrator/src/w.ts',
  function: 'caller',
  shape: 'helper-built argv',
  ordinal: 1,
  line: 2,
  reason: 'forwards args',
  ...over,
})

const scan = (source: string) => branchMoveCalls({ 'orchestrator/src/w.ts': source }).unresolved

test('a baselined unreadable git call is counted and does not make the check unchecked', () => {
  const result = unreadableAgainstBaseline(scan(unreadable()), [entry()])

  expect(result).toMatchObject({ stale: [], baselined: 1 })
  expect(result.fresh).toEqual([])
})

test('a new unreadable git call outside the baseline is fresh, so the check is unchecked', () => {
  const result = unreadableAgainstBaseline(scan(unreadable()), [entry({ function: 'other' })])

  expect(result.fresh.map(({ functionName }) => functionName)).toEqual(['caller'])
  expect(result.baselined).toBe(0)
})

test('shifting lines above a baselined call does not fail it', () => {
  const result = unreadableAgainstBaseline(scan(unreadable('\n\n')), [entry()])

  expect(result).toMatchObject({ fresh: [], stale: [], baselined: 1 })
})

test('removing the unreadable call from a baselined function makes its entry stale', () => {
  const clean = `${wrapper}function caller() { return wrap(['status']) }`
  const result = unreadableAgainstBaseline(scan(clean), [entry()])

  expect(result.stale).toEqual(['orchestrator/src/w.ts#caller:helper-built argv:1'])
})

test('reads a runner whose git array sits inside a callback that does not declare the parameter', () => {
  const { moves, unresolved } = branchMoveCalls({
    'orchestrator/src/nested.ts':
      "function git(args: string[]) { return retry(['git', ...args], () => spawn(['git', ...args])) }\nfunction a() { git(['switch', 'x']) }",
  })

  expect(unresolved).toEqual([])
  expect(moves.map(({ command }) => command)).toEqual(['switch'])
})

test('the verdict is unchecked for a new unreadable call, refuted for a stale entry, ok when baselined', () => {
  const unresolved = scan(
    "function wrap(args: string[]) { return spawn(['git', ...args]) }\nfunction caller() { return wrap(build()) }",
  )
  const empty = { moves: [], unresolved: [] }

  expect(mainCheckoutVerdict({ moves: [], unresolved }, [])).toMatchObject({ exit: 77 })
  expect(mainCheckoutVerdict(empty, [entry()])).toMatchObject({ exit: 1 })
  expect(mainCheckoutVerdict({ moves: [], unresolved }, [entry()]).exit).toBe(0)
})
