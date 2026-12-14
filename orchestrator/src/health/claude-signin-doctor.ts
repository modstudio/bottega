// concern: claude-signin-doctor
/** Diagnoses the setup-owned interactive Claude Code sign-in shim. */

import { startBoundedSyncBytes } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { readMachineValue } from '../../../shared/machine-config.ts'
import {
  CLAUDE_OAUTH_ENV_NAME,
  claudeOAuthCredentialSetCommand,
  claudeTokenChoice,
  namedClaudeTokenSetCommand,
} from '../agent/claude-oauth-token.ts'
import { type Project, projects as registeredProjects } from '../project/projects.ts'
import {
  type ClaudeSigninInstallationState,
  gatherClaudeSigninPlanFact,
  inspectClaudeSigninInstallation,
} from '../setup/claude-signin.ts'
import type { DoctorReporter } from './doctor-reporter.ts'

export type ClaudeSigninDoctorFact = {
  enabled: boolean
  installation: ClaudeSigninInstallationState | null
  token: string | null
  tokenResolved: boolean | null
  signIn: 'login' | 'token' | 'none'
  loginEnds: string | null
  probeError: string | null
}

export type ClaudeSigninDoctorReport = { lines: string[]; failed: boolean }

function renderNamedClaudeTokenDoctor(
  fact: ClaudeSigninDoctorFact & { token: string },
): ClaudeSigninDoctorReport {
  const resolved = fact.tokenResolved === true
  const state = resolved ? 'resolved' : fact.probeError ? 'unchecked' : 'missing'
  const lines = [`claude token ${fact.token} · ${state}`]
  if (fact.installation !== 'installed') lines.push(`  ${PLATFORM_SLUG} machine setup apply`)
  if (state === 'unchecked')
    lines.push(`  could not check: ${fact.probeError}; retry ${PLATFORM_SLUG} machine doctor`)
  if (state === 'missing') lines.push(`  ${namedClaudeTokenSetCommand(fact.token)}`)
  return { lines, failed: fact.installation !== 'installed' || !resolved }
}

export function renderClaudeSigninDoctor(fact: ClaudeSigninDoctorFact): ClaudeSigninDoctorReport {
  if (!fact.enabled) return { lines: ['claude sign-in off'], failed: false }
  if (fact.token) return renderNamedClaudeTokenDoctor({ ...fact, token: fact.token })
  const probeFailed = fact.signIn !== 'login' && fact.probeError !== null
  const use =
    fact.signIn === 'login'
      ? `login${fact.loginEnds ? ` (ends ${fact.loginEnds})` : ''}`
      : probeFailed
        ? `unknown (could not check the token: ${fact.probeError})`
        : fact.signIn
  const lines = [`claude sign-in on · ${fact.installation ?? 'missing'} · would use ${use}`]
  if (fact.installation !== 'installed' || probeFailed)
    lines.push(`  ${PLATFORM_SLUG} machine setup apply`)
  if (fact.signIn === 'none' && !probeFailed) lines.push(`  ${claudeOAuthCredentialSetCommand()}`)
  return {
    lines,
    failed: fact.installation !== 'installed' || fact.signIn === 'none' || probeFailed,
  }
}

type LoginProbe = () => { signedIn: boolean; ends: string | null }

function storedLoginProbe(): ReturnType<LoginProbe> {
  const bin = Bun.which('claude', { PATH: process.env.PATH })
  if (!bin) return { signedIn: false, ends: null }
  const environment = { ...process.env }
  delete environment[CLAUDE_OAUTH_ENV_NAME]
  delete environment.ANTHROPIC_API_KEY
  delete environment.ANTHROPIC_AUTH_TOKEN
  try {
    const result = startBoundedSyncBytes([bin, 'auth', 'status', '--text'], {
      budget: 'setup-command',
      env: environment,
    })
    if (result.exitCode !== 0) return { signedIn: false, ends: null }
    const output = `${result.stdout.toString()}\n${result.stderr}`
    const ends = output.match(/^Sign-in ends:\s*(.+)$/im)?.[1]?.trim() ?? null
    return { signedIn: true, ends }
  } catch {
    return { signedIn: false, ends: null }
  }
}

async function claudeSigninDoctorReport(
  projects: readonly Project[],
  environment: Record<string, string | undefined> = process.env,
  probeLogin: LoginProbe = storedLoginProbe,
): Promise<ClaudeSigninDoctorReport> {
  const choice = claudeTokenChoice(readMachineValue('machine.claude_token', environment))
  const enabled =
    choice.kind === 'named' || readMachineValue('machine.claude_token_signin', environment) === 'on'
  if (!enabled)
    return renderClaudeSigninDoctor({
      enabled,
      installation: null,
      token: null,
      tokenResolved: null,
      signIn: 'none',
      loginEnds: null,
      probeError: null,
    })
  const plan = await gatherClaudeSigninPlanFact(projects, environment)
  const login = choice.kind === 'project' ? probeLogin() : { signedIn: false, ends: null }
  return renderClaudeSigninDoctor({
    enabled,
    installation: await inspectClaudeSigninInstallation(plan.project, environment, plan.token),
    token: plan.token,
    tokenResolved: plan.tokenResolved,
    signIn: login.signedIn ? 'login' : plan.project ? 'token' : 'none',
    loginEnds: login.ends,
    probeError: plan.probeError,
  })
}

export async function reportClaudeSigninDoctor(
  presentation: Pick<DoctorReporter, 'log' | 'exitCode'>,
): Promise<void> {
  const report = await claudeSigninDoctorReport(registeredProjects())
  for (const line of report.lines) presentation.log(line)
  if (report.failed) presentation.exitCode(1)
}
