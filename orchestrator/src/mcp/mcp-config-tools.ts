// concern: mcp-config-tools
/** Thin MCP schemas over the one config-store factory. */

import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  CONFIG_PLAIN_TYPES,
  CONFIG_SECRET_TYPES,
  CONFIG_TYPES,
  type ConfigType,
  parseConfigPath,
} from '../../../shared/config-store.ts'
import { runtimeConfigProject, runtimeConfigStore } from '../config-store/runtime.ts'
import type { ListedConfig } from '../config-store/service.ts'

const output = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
  structuredContent: value as Record<string, unknown>,
})

function visible(row: ListedConfig) {
  return {
    path: row.path,
    variable: row.variable,
    type: row.type,
    scope: row.scope,
    projectId: row.projectId,
    mode: row.mode,
    environment: row.environment,
    ...(row.plainValue === undefined ? { hint: row.hint } : { value: row.plainValue }),
  }
}

type ConfigToolPorts = {
  store: typeof runtimeConfigStore
  project: typeof runtimeConfigProject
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
      return output({ items: rows.map(visible) })
    },
  )
  server.registerTool(
    'get_config',
    {
      description: 'Get one reachable plain value or secret hint.',
      inputSchema: { path: z.string(), project: z.string().optional() },
    },
    async ({ path, project }) =>
      output(visible(await ports.store().getConfig(path, await ports.project({ project })))),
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
      const last = parseConfigPath(path).at(-1)
      if (last !== type) throw new Error(`type ${type} does not fit config path ${path}`)
      const target = await ports.project({ project })
      return output(
        visible(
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
