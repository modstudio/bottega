// concern: mcp-config-tools
/** Thin MCP schemas over the one config-store factory. */

import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { requestedSpace } from '../../../shared/command-space.ts'
import {
  assertConfigTypeFitsPath,
  CONFIG_PLAIN_TYPES,
  CONFIG_SECRET_TYPES,
  CONFIG_TYPES,
  type ConfigType,
} from '../../../shared/config-store.ts'
import { listMachineEntries } from '../../../shared/machine-config.ts'
import { readRecordSessionToken } from '../../../shared/record-session.ts'
import { validateConfigBinding } from '../config/config-binding.ts'
import { routeConfigName } from '../config/config-name-routing.ts'
import { resolveConfigSpaceDestination } from '../config/config-space-destination.ts'
import { hostedConfigClient } from '../config/hosted-config-call-outcome.ts'
import { getConfigEntry, listEntries, setConfigEntry } from '../config/machine-settings.ts'
import { presentConfigValue } from '../config-store/presentation.ts'
import { runtimeConfigProject, runtimeConfigStore } from '../config-store/runtime.ts'

const output = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
  structuredContent: value as Record<string, unknown>,
})

type ConfigToolPorts = {
  store: typeof runtimeConfigStore
  project: typeof runtimeConfigProject
  client: typeof hostedConfigClient
  getSetting: typeof getConfigEntry
  listMachineSettings: typeof listMachineEntries
  listSettings: typeof listEntries
  setSetting: typeof setConfigEntry
  hasRecordSession(): boolean
}

function registerListConfigTool(server: McpServer, ports: ConfigToolPorts): void {
  server.registerTool(
    'list_config',
    {
      description: 'List reachable typed configuration values and secret hints.',
      inputSchema: {
        project: z.string().optional(),
        path: z.string().optional().describe('Value path prefix.'),
        machine: z.boolean().optional(),
      },
    },
    async ({ project, path, machine }) => {
      const space = requestedSpace()
      if (machine && space) throw new Error('machine and space are mutually exclusive')
      const settings = ports.listMachineSettings()
      if (machine) return output({ items: settings })
      if (!ports.hasRecordSession())
        return output({
          items: settings,
          notice: `hosted values need sign-in: ${PLATFORM_SLUG} record sign-in`,
        })
      const client = ports.client()
      const destination = space
        ? await resolveConfigSpaceDestination(space, ports.project, project)
        : {}
      const [entries, rows] = await Promise.all([
        ports.listSettings(client, destination),
        ports.store().listConfig(await ports.project({ project, space }), path),
      ])
      return output({ items: [...settings, ...entries, ...rows.map(presentConfigValue)] })
    },
  )
}

function registerGetConfigTool(server: McpServer, ports: ConfigToolPorts): void {
  server.registerTool(
    'get_config',
    {
      description: 'Get one reachable plain value or secret hint.',
      inputSchema: {
        path: z.string(),
        machine: z.boolean().optional(),
        project: z.string().optional(),
        mode: z.enum(['live', 'test', 'default']).optional(),
        environment: z.literal('local').optional(),
      },
    },
    async ({ path, machine, project, mode, environment }) => {
      const space = requestedSpace()
      const route = routeConfigName(path, { machine, space: space !== undefined })
      if (route.kind === 'setting') {
        const client = route.home === 'machine' ? undefined : ports.client()
        const destination = space
          ? await resolveConfigSpaceDestination(space, ports.project, project)
          : {}
        return output(
          await ports.getSetting(
            route.key,
            route.home,
            client,
            process.env,
            () => client ?? ports.client(),
            destination,
          ),
        )
      }
      return output(
        presentConfigValue(
          await ports
            .store()
            .getConfigMetadata(
              route.path,
              await ports.project(space ? { project, space } : { project }),
              {
                mode: mode ?? 'default',
                environment: environment ?? 'local',
              },
            ),
        ),
      )
    },
  )
}

function registerSetConfigTool(server: McpServer, ports: ConfigToolPorts): void {
  server.registerTool(
    'set_config',
    {
      description: 'Set one plain typed configuration value. Secrets use the CLI.',
      inputSchema: {
        path: z.string(),
        type: z.enum(CONFIG_TYPES).optional(),
        value: z.string(),
        machine: z.boolean().optional(),
        project: z.string().optional(),
        scope: z.enum(['personal', 'shared']).optional(),
      },
    },
    async ({ path, type, value, machine, project, scope }) => {
      const space = requestedSpace()
      if (space && project) validateConfigBinding({ space, project })
      const route = routeConfigName(path, { machine, space: space !== undefined })
      if (route.kind === 'setting') {
        const client = route.home === 'machine' ? undefined : ports.client()
        const destination = space
          ? await resolveConfigSpaceDestination(space, ports.project)
          : undefined
        const written = await ports.setSetting(
          route.key,
          value,
          route.home,
          undefined,
          client,
          process.env,
          () => client ?? ports.client(),
          { destination, spaceSlug: space },
        )
        return output(written.row)
      }
      if (!type) throw new Error('a value path requires type')
      if ((CONFIG_SECRET_TYPES as readonly string[]).includes(type))
        throw new Error(
          `secret type ${type} must be set with ${PLATFORM_SLUG} config set ${path} --type ${type}`,
        )
      if (!(CONFIG_PLAIN_TYPES as readonly string[]).includes(type))
        throw new Error('invalid plain config type')
      assertConfigTypeFitsPath(route.path, type as ConfigType)
      const target = await ports.project(space ? { space } : { project })
      return output(
        presentConfigValue(
          await ports.store().setConfig({
            path: route.path,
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

export function registerConfigTools(
  server: McpServer,
  overrides: Partial<ConfigToolPorts> = {},
): void {
  const ports: ConfigToolPorts = {
    store: runtimeConfigStore,
    project: runtimeConfigProject,
    client: hostedConfigClient,
    getSetting: getConfigEntry,
    listMachineSettings: listMachineEntries,
    listSettings: listEntries,
    setSetting: setConfigEntry,
    hasRecordSession: () => readRecordSessionToken() !== null,
    ...overrides,
  }
  registerListConfigTool(server, ports)
  registerGetConfigTool(server, ports)
  registerSetConfigTool(server, ports)
}
