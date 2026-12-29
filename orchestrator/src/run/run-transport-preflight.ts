// concern: worker transport preflight before run resource provisioning
import { type Agent, minimumCliVersionRefusal } from '../agent/agents.ts'
import { workerHarnessName } from '../agent/worker-launch-env.ts'
import type { Job } from '../jobs/jobs.ts'
import type { Project } from '../project/projects.ts'
import {
  type CodexLaunchPermissions,
  codexAcpConfinementRefusal,
  decideCodexSandbox,
} from '../sandbox/codex-sandbox.ts'
import { workerDenyReadPaths } from '../sandbox/worker-deny-read-paths.ts'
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
  return codexAcpConfinementRefusal({
    ...input,
    agent: input.agent.name,
    harness: workerHarnessName(input.agent),
  })
}

export function prepareRunTransport(input: {
  agent: Agent
  transport: TransportName
  job: Job
  project: Project | null
  reserveId?: string
  agentExplicit?: boolean
  firstTurn: boolean
}): CodexLaunchPermissions {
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
  const native = decideCodexSandbox()
  if (workerHarnessName(agent) !== 'codex' || transport !== 'cli') return native
  enforceRunStartupRefusal(reserveId, minimumCliVersionRefusal(agent))
  return { ...native, denyReadPaths: workerDenyReadPaths(project) }
}
