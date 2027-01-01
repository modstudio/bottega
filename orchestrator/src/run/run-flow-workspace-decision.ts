// concern: workspace choice for a writing run on a numbered flow

export type FlowWorkspaceFacts = {
  flow: {
    foreignLease: boolean
    landed: boolean
    ready: boolean
    recoveryNeeded: boolean
    liveWriter: number | null
    dirtyPaths: readonly string[]
  } | null
  explicitBase: boolean
}

export function decideFlowWorkspace({ flow, explicitBase }: FlowWorkspaceFacts) {
  if (!flow) return 'legacy'
  if (flow.foreignLease) return 'foreign-lease'
  if (flow.landed) return 'landed'
  if (flow.ready && explicitBase) return 'base'
  if (flow.liveWriter !== null) return 'writer'
  if (flow.recoveryNeeded) return 'recover'
  if (flow.dirtyPaths.length) return 'dirty'
  return flow.ready ? 'attach' : 'make'
}
