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
  assertConfigTypeFitsPath,
  presentConfigValue,
} from '../../../shared/config-store.ts'
import { runtimeConfigProject, runtimeConfigStore } from '../config-store/runtime.ts'

const output = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
  structuredContent: value as Record<string, unknown>,
})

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
      return output({ items: rows.map(presentConfigValue) })
    },
  )
  server.registerTool(
    'get_config',
    {
      description: 'Get one reachable plain value or secret hint.',
      inputSchema: { path: z.string(), project: z.string().optional() },
    },
    async ({ path, project }) =>
      output(
        presentConfigValue(await ports.store().getConfig(path, await ports.project({ project }))),
      ),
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
