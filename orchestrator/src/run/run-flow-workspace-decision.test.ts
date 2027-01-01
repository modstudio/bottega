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
  [null, false, 'legacy'],
  [{ ...ready, foreignLease: true, landed: true }, false, 'foreign-lease'],
  [{ ...ready, landed: true }, false, 'landed'],
  [ready, true, 'base'],
  [{ ...ready, liveWriter: 42, dirtyPaths: ['one'] }, false, 'writer'],
  [{ ...ready, ready: false, recoveryNeeded: true }, false, 'recover'],
  [{ ...ready, dirtyPaths: ['one'] }, false, 'dirty'],
  [ready, false, 'attach'],
  [{ ...ready, ready: false }, true, 'make'],
] satisfies [FlowWorkspaceFacts['flow'], boolean, string][])(
  'selects the workspace outcome for %j with base=%s',
  (flow, explicitBase, outcome) => {
    expect(decideFlowWorkspace({ flow, explicitBase })).toBe(outcome)
  },
)
