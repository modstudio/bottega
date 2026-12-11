// concern: mcp-config-tools
/** Thin MCP schemas over the one config-store factory. */

import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  assertConfigTypeFitsPath,
  CONFIG_PLAIN_TYPES,
  CONFIG_SECRET_TYPES,
  CONFIG_TYPES,
  type ConfigType,
  parseConfigPath,
} from '../../../shared/config-store.ts'
import { presentConfigValue } from '../config-store/presentation.ts'
import { runtimeConfigProject, runtimeConfigStore } from '../config-store/runtime.ts'

const output = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
  structuredContent: value as Record<string, unknown>,
})

type ConfigToolPorts = {
  store: typeof runtimeConfigStore
  project: typeof runtimeConfigProject
}

function validateConfigPath(path: string): void {
  try {
    parseConfigPath(path)
  } catch (error) {
    const shape = error instanceof Error ? error.message : String(error)
    throw new Error(`config path ${path} is invalid: ${shape}`)
  }
}

export function registerConfigTools(
  server: McpServer,
  ports: ConfigToolPorts = { store: runtimeConfigStore, project: runtimeConfigProject },
): void {
  server.registerTool(
    'list_config',
    {
      description: 'List reachable typed configuration values and secret hints.',
      inputSchema: { project: z.string().optional(), path: z.string().optional() },
    },
    async ({ project, path }) => {
      const rows = await ports.store().listConfig(await ports.project({ project }), path)
      return output({ items: rows.map(presentConfigValue) })
    },
  )
  server.registerTool(
    'get_config',
    {
      description: 'Get one reachable plain value or secret hint.',
      inputSchema: {
        path: z.string(),
        project: z.string().optional(),
        mode: z.enum(['live', 'test', 'default']).optional(),
        environment: z.literal('local').optional(),
      },
    },
    async ({ path, project, mode, environment }) => {
      validateConfigPath(path)
      return output(
        presentConfigValue(
          await ports.store().getConfigMetadata(path, await ports.project({ project }), {
            mode: mode ?? 'default',
            environment: environment ?? 'local',
          }),
        ),
      )
    },
  )
  server.registerTool(
    'set_config',
    {
      description: 'Set one plain typed configuration value. Secrets use the CLI.',
      inputSchema: {
        path: z.string(),
        type: z.enum(CONFIG_TYPES),
        value: z.string(),
        project: z.string().optional(),
        scope: z.enum(['personal', 'shared']).optional(),
      },
    },
    async ({ path, type, value, project, scope }) => {
      if ((CONFIG_SECRET_TYPES as readonly string[]).includes(type))
        throw new Error(
          `secret type ${type} must be set with ${PLATFORM_SLUG} config set ${path} --type ${type}`,
        )
      if (!(CONFIG_PLAIN_TYPES as readonly string[]).includes(type))
        throw new Error('invalid plain config type')
      assertConfigTypeFitsPath(path, type as ConfigType)
      const target = await ports.project({ project })
      return output(
        presentConfigValue(
          await ports.store().setConfig({
            path,
            type: type as ConfigType,
            value,
            project: target,
            scope: scope ?? 'personal',
          }),
        ),
      )
    },
  )
}
