import { afterEach, beforeEach, expect, test } from 'bun:test'
import { addRun } from '../../test/fixtures/store.ts'
import { installResolvedOverrideRequest } from '../../test/override-install.ts'
import { db } from '../database/db.ts'
import { installOverrideRequest } from '../refusal-override/refusal-override-pass.ts'
import { admitKeyedTurn, passUnboundRun } from './keyed-run-cursor-admission-adapter.ts'

const priorSession = process.env.CLAUDE_CODE_SESSION_ID

beforeEach(() => {
  process.env.CLAUDE_CODE_SESSION_ID = 'starting-session'
})
afterEach(() => {
  installOverrideRequest(null)
  if (priorSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
  else process.env.CLAUDE_CODE_SESSION_ID = priorSession
})

function keyedChain(key: string): string {
  const root = addRun({ agent: 'codex', job: 'implement', status: 'ok' })
  db().query('UPDATE run SET launch_key=? WHERE record_id=?').run(key, root)
  return root
}

function passTheStart(
  key: string,
  type: 'user' | 'bypass' = 'user',
  actors?: 'allow' | 'ask' | 'deny',
): string | null {
  installResolvedOverrideRequest(
    {
      code: 'dispatch.unbound-run',
      reason: 'the user ruled the keyed run may start without its cursor',
      type,
      rulingId: null,
    },
    { actors },
  )
  const warning = passUnboundRun({ kind: 'task', id: key })
  installOverrideRequest(null)
  return warning
}

test('a start that passed the refusal carries into the answer, continue and retry of the same session', async () => {
  const root = keyedChain('DEV-2805')
  for (const turn of ['answer', 'continue', 'retry'] as const)
    await expect(admitKeyedTurn({ runId: root, turn })).rejects.toThrow('dispatch.unbound-run')

  const warning = passTheStart('DEV-2805')
  expect(warning).toContain('passed through the override entry (dispatch.unbound-run')

  for (const turn of ['answer', 'continue', 'retry'] as const)
    expect(await admitKeyedTurn({ runId: root, turn })).toEqual({
      warning: null,
      binding: undefined,
    })
  // The carry reads the one recorded pass; no later turn records another.
  expect(
    db().query("SELECT COUNT(*) n FROM refusal_override WHERE code='dispatch.unbound-run'").get(),
  ).toEqual({ n: 1 })
})

test('a different session or a different task finds no carried pass and is refused', async () => {
  const root = keyedChain('DEV-2805')
  const other = keyedChain('DEV-9999')
  passTheStart('DEV-2805')

  expect(await admitKeyedTurn({ runId: root, turn: 'continue' })).toMatchObject({ warning: null })
  await expect(admitKeyedTurn({ runId: other, turn: 'continue' })).rejects.toThrow(
    'dispatch.unbound-run',
  )

  process.env.CLAUDE_CODE_SESSION_ID = 'another-session'
  for (const turn of ['answer', 'continue', 'retry'] as const)
    await expect(admitKeyedTurn({ runId: root, turn })).rejects.toThrow('dispatch.unbound-run')
})

test('an answer refusal offers no override and a continue refusal names the entry form', async () => {
  const root = keyedChain('DEV-2805')
  const answered = await admitKeyedTurn({ runId: root, turn: 'answer' }).catch(
    (error: Error) => error.message,
  )
  expect(answered).toContain('refusal: dispatch.unbound-run')
  expect(answered).not.toContain('--override')
  const continued = await admitKeyedTurn({ runId: root, turn: 'continue' }).catch(
    (error: Error) => error.message,
  )
  expect(continued).toContain('--override dispatch.unbound-run --reason')
  expect(continued).not.toContain('--override-unbound')
})

test('a bypass override cannot pass the keyed refusal whose rule is ask and leaves no carried pass', async () => {
  const root = keyedChain('DEV-2805')
  expect(() => passTheStart('DEV-2805', 'bypass', 'ask')).toThrow('refusal-override.agent-refused')
  await expect(admitKeyedTurn({ runId: root, turn: 'continue' })).rejects.toThrow(
    'dispatch.unbound-run',
  )
})

test('an unkeyed chain carries its project-subject pass into later turns of the same session only', async () => {
  const root = addRun({ agent: 'codex', job: 'implement', status: 'ok' })
  await expect(admitKeyedTurn({ runId: root, turn: 'continue' })).rejects.toThrow(
    'dispatch.unbound-run',
  )
  installResolvedOverrideRequest({
    code: 'dispatch.unbound-run',
    reason: 'the user ruled the unkeyed run may start without its cursor',
    type: 'user',
    rulingId: null,
  })
  const subject = { kind: 'project', id: 'run-fixture' } as const
  expect(passUnboundRun(subject)).toContain('passed through the override entry')
  installOverrideRequest(null)

  expect(await admitKeyedTurn({ runId: root, turn: 'continue' })).toMatchObject({ warning: null })
  process.env.CLAUDE_CODE_SESSION_ID = 'another-session'
  await expect(admitKeyedTurn({ runId: root, turn: 'continue' })).rejects.toThrow(
    'dispatch.unbound-run',
  )
})
