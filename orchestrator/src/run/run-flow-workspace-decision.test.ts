import { expect, test } from 'bun:test'
import { decideFlowWorkspace, type FlowWorkspaceFacts } from './run-flow-workspace-decision.ts'

const ready = {
  foreignLease: false,
  landed: false,
  ready: true,
  recoveryNeeded: false,
  liveWriter: null,
  dirtyPaths: [],
} satisfies FlowWorkspaceFacts['flow']

test.each([
  [null, false, false, 'legacy'],
  [ready, false, true, 'legacy'],
  [{ ...ready, foreignLease: true, landed: true }, false, false, 'foreign-lease'],
  [{ ...ready, landed: true }, false, false, 'landed'],
  [ready, true, false, 'base'],
  [{ ...ready, liveWriter: 42, dirtyPaths: ['one'] }, false, false, 'writer'],
  [{ ...ready, ready: false, recoveryNeeded: true }, false, false, 'recover'],
  [{ ...ready, dirtyPaths: ['one'] }, false, false, 'dirty'],
  [ready, false, false, 'attach'],
  [{ ...ready, ready: false }, true, false, 'make'],
] satisfies [FlowWorkspaceFacts['flow'], boolean, boolean, string][])(
  'selects the workspace outcome for %j with base=%s and continue=%s',
  (flow, explicitBase, continued, outcome) => {
    expect(decideFlowWorkspace({ flow, explicitBase, continued })).toBe(outcome)
  },
)
