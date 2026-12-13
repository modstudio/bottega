import { dirname } from 'node:path'
import { CONFIG_HOME_ENV, resolveConfigRoot } from '../../../shared/config-directory.ts'
import { resolveStateRoot, STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import { runHarnessStateDir } from '../run-owned-paths.ts'
import type { TransportStartOpts } from './transport.ts'

function opencodeConfigContent(baseUrl: string, model: string, apiKey: string): string {
  return JSON.stringify({
    model: `orch-local/${model}`,
    provider: {
      'orch-local': {
        npm: '@ai-sdk/openai-compatible',
        name: 'orchestrator local backend',
        options: { baseURL: baseUrl, apiKey },
        models: { [model]: { name: model } },
      },
    },
  })
}

/** Build an ACP child environment while keeping harness-owned roots isolated. */
export function acpEnvironment(opts: TransportStartOpts): Record<string, string> {
  const env: Record<string, string> = {
    ...opts.env,
    ...opts.recipeEnvironment,
    NO_BROWSER: '1',
    INITIAL_AGENT_MODE: 'read-only',
  }
  if (opts.model) env.CODEX_CONFIG = JSON.stringify({ model: opts.model })
  if (opts.agent.harness === 'opencode' && opts.agent.baseUrl && opts.model) {
    env.OPENCODE_CONFIG_CONTENT = opencodeConfigContent(
      opts.agent.baseUrl,
      opts.model,
      opts.env.OPENAI_API_KEY!,
    )
  }
  if (opts.agent.harness === 'goose') {
    const stateDir = opts.srt ? runHarnessStateDir(opts.srt.runtimeDir) : dirname(opts.outPath)
    const parentEnvironment = { ...env }
    if (!parentEnvironment[CONFIG_HOME_ENV])
      env[CONFIG_HOME_ENV] = resolveConfigRoot(parentEnvironment)
    if (!parentEnvironment[STATE_HOME_ENV])
      env[STATE_HOME_ENV] = resolveStateRoot(parentEnvironment)
    env.XDG_STATE_HOME = stateDir
    env.XDG_DATA_HOME = stateDir
    env.XDG_CONFIG_HOME = stateDir
  }
  return env
}
