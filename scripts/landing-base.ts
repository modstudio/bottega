import { forkPointOrThrow } from '../orchestrator/src/lineage/lineage-git.ts'

type CpuTime = { user: number | bigint; system: number | bigint }

type LandingBase = {
  commit: string
  command: string[]
  cpuTime?: CpuTime
}

export function resolveLandingBase(root: string, checkName: string): LandingBase {
  const landingBranch = process.env.GITHUB_BASE_REF || 'main'
  return resolveRemoteLandingBase(root, checkName, landingBranch)
}

function resolveRemoteLandingBase(
  root: string,
  checkName: string,
  landingBranch: string,
): LandingBase {
  const remoteBranch = `origin/${landingBranch}`
  const command = ['git', `merge${'-base'}`, remoteBranch, 'HEAD']
  let commit: string
  try {
    commit = forkPointOrThrow(root, remoteBranch, 'HEAD')
  } catch (error) {
    throw new Error(
      `${checkName} could not resolve CI merge base with ${remoteBranch}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return {
    commit,
    command,
  }
}

/** Resolve only the registered landing branch, refusing contradictory CI metadata. */
export function resolveRegisteredLandingBase(
  root: string,
  checkName: string,
  registeredLandingBranch: string,
): LandingBase {
  const githubBase = process.env.GITHUB_BASE_REF?.trim()
  if (githubBase && githubBase !== registeredLandingBranch) {
    throw new Error(
      `${checkName} refuses GITHUB_BASE_REF ${githubBase}: the project register names ${registeredLandingBranch} as trunk`,
    )
  }
  return resolveRemoteLandingBase(root, checkName, registeredLandingBranch)
}
