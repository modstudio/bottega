import { describe, expect, test } from 'bun:test'
import type { HookRefusal } from '../shared/hook-refusals.ts'
import { hookRefusalFindings, isHookFile } from './check-hook-refusals.ts'

const DENY = `print(json.dumps({"hookSpecificOutput": {"permissionDecision": "deny"}}))`
const never = (hook: string, over: Partial<HookRefusal> = {}): HookRefusal => ({
  code: 'hook.fixture-refused',
  hook,
  policy: 'never',
  subjectKind: null,
  condition: 'a fixture',
  reason: 'a fixture never passes',
  ...over,
})
const passable = (hook: string): HookRefusal => ({
  code: 'hook.fixture-passable',
  hook,
  policy: 'bypassable',
  subjectKind: 'branch',
  condition: 'a fixture',
  remedy: '{bin} --override {code} override grant --subject-id {id}',
})

describe('hookRefusalFindings', () => {
  test('fails a fixture hook that refuses without a registry entry', () => {
    const findings = hookRefusalFindings({ 'orchestrator/hooks/fixture.py': DENY }, [])
    expect(findings).toEqual([
      'orchestrator/hooks/fixture.py: can refuse but is not classified in shared/hook-refusals.json; add an entry with a policy and, for never, a reason',
    ])
  })

  test.each([
    ['a block decision', `{"decision": "block", "reason": "x"}`],
    ['a shell exit 1', 'echo no >&2\nexit 1'],
    ['a python exit', 'sys.exit(1)'],
  ])('flags %s as a refusal', (_label, text) => {
    expect(hookRefusalFindings({ '.githooks/fixture': text }, [])).toHaveLength(1)
  })

  test('a hook that never refuses needs no entry', () => {
    expect(hookRefusalFindings({ 'orchestrator/hooks/quiet.py': 'return 0' }, [])).toEqual([])
  })

  test('a classified never hook passes, and a never entry needs a reason', () => {
    const file = 'orchestrator/hooks/fixture.py'
    expect(hookRefusalFindings({ [file]: DENY }, [never(file)])).toEqual([])
    expect(hookRefusalFindings({ [file]: DENY }, [never(file, { reason: ' ' })])).toEqual([
      'hook.fixture-refused: a never entry needs a one-line reason',
    ])
  })

  test('a passable hook must name the override entry in its text', () => {
    const file = '.githooks/fixture'
    expect(hookRefusalFindings({ [file]: 'exit 1' }, [passable(file)])).toEqual([
      `${file}: hook.fixture-passable is passable but the hook text does not name the override entry; print entry_line("hook.fixture-passable", <subject>)`,
    ])
    expect(
      hookRefusalFindings({ [file]: 'hook.fixture-passable override grant\nexit 1' }, [
        passable(file),
      ]),
    ).toEqual([])
  })

  test('a hook with an environment bypass of its own is flagged', () => {
    const file = 'orchestrator/hooks/fixture.py'
    const findings = hookRefusalFindings({ [file]: `${DENY}\nos.environ.get("BOTTEGA_ALLOW_X")` }, [
      never(file),
    ])
    expect(findings).toHaveLength(1)
    expect(findings[0]).toContain('override path of its own')
  })

  test('the worker branch variable is not an override path', () => {
    const file = 'orchestrator/hooks/fixture.py'
    expect(
      hookRefusalFindings({ [file]: `${DENY}\nBOTTEGA_ALLOWED_GIT_REF` }, [never(file)]),
    ).toEqual([])
  })

  test('a registry entry for a missing hook file and a duplicate code are flagged', () => {
    const findings = hookRefusalFindings({}, [
      never('orchestrator/hooks/absent.py'),
      never('orchestrator/hooks/absent.py'),
    ])
    expect(findings).toContain('hook.fixture-refused: duplicate registry code')
    expect(findings).toContain(
      'hook.fixture-refused: hook file orchestrator/hooks/absent.py does not exist',
    )
  })
})

test('tests and helper modules are not hooks', () => {
  expect(isHookFile('orchestrator/hooks/test_block_agent.py')).toBe(false)
  expect(isHookFile('orchestrator/hooks/block-agent.py')).toBe(true)
})
