// concern: worker transport preflight before run resource provisioning
import { type Agent, minimumCliVersionRefusal } from '../agent/agents.ts'
import { workerHarnessName } from '../agent/worker-launch-env.ts'
import type { Job } from '../jobs/jobs.ts'
import type { Project } from '../project/projects.ts'
import { codexAcpConfinementRefusal, decideCodexSandbox } from '../sandbox/codex-sandbox.ts'
import {
  isWritingAcpRun,
  selectReadonlySandboxKind,
  workerDenyReadPaths,
} from '../sandbox/sandbox.ts'
import { assertAcpReady, type TransportName } from '../transport/transport.ts'
import { assertAcpPolicyAllowed } from './run-acp-policy.ts'
import { enforceRunStartupRefusal, recordRunStartupFailure } from './run-startup-failure.ts'

export function runCodexAcpRefusal(input: {
  agent: { name: string; harness?: string }
  transport: TransportName
  readsRepo: boolean
  writesRepo: boolean
  projectPresent: boolean
  override?: string
}): string | null {
  const harness = workerHarnessName(input.agent)
  if (harness !== 'codex' || input.transport !== 'acp') return null
  // Writing ACP requires SRT and refuses missing roots or a host override.
  if (isWritingAcpRun(input.transport, input.writesRepo)) return null
  const kind = selectReadonlySandboxKind({
    ...input,
    agent: input.agent.name,
    worktreePresent: true,
  })
  return codexAcpConfinementRefusal(harness, input.transport, kind.sandbox)
}

export function prepareRunTransport(input: {
  agent: Agent
  transport: TransportName
  job: Job
  project: Project | null
  reserveId?: string
  agentExplicit?: boolean
  firstTurn: boolean
}) {
  const { agent, transport, job, project, reserveId } = input
  if (transport === 'acp') {
    enforceRunStartupRefusal(
      reserveId,
      runCodexAcpRefusal({
        agent,
        transport,
        readsRepo: Boolean(job.needs.readsRepo),
        writesRepo: Boolean(job.needs.writesRepo),
        projectPresent: Boolean(project),
        override: process.env.BOTTEGA_SANDBOX,
      }),
    )
    try {
      assertAcpPolicyAllowed(job.name, agent.name, agent, input.agentExplicit, input.firstTurn)
      assertAcpReady(agent.name, agent)
    } catch (error) {
      recordRunStartupFailure(reserveId, error)
      throw error
    }
  }
  const { sandbox, workspaceWriteNetworkAccess } = decideCodexSandbox()
  const native = { sandbox, sandboxWorkspaceWriteNetworkAccess: workspaceWriteNetworkAccess }
  if (workerHarnessName(agent) !== 'codex' || transport !== 'cli') return native
  enforceRunStartupRefusal(reserveId, minimumCliVersionRefusal(agent))
  return { ...native, denyReadPaths: workerDenyReadPaths(project) }
}
