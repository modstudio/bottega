import { dirname, normalize } from 'node:path'
import type { ImportBoundary } from './architecture-boundaries.ts'

const boundary = (
  name: string,
  file: string,
  allowed: string[],
  reason: string,
  typeOnlyAllowed: string[] = [],
): ImportBoundary => ({
  name,
  file,
  allowed: allowed.map((target) =>
    target.startsWith('.') ? normalize(`${dirname(file)}/${target}`) : target,
  ),
  typeOnlyAllowed: typeOnlyAllowed.map((target) =>
    target.startsWith('.') ? normalize(`${dirname(file)}/${target}`) : target,
  ),
  reason,
})

export const mcpBoundarySpecs: ImportBoundary[] = [
  boundary(
    'task-key-lookup-boundary',
    'orchestrator/src/dispatch/task-key-lookup.ts',
    [
      '../../../shared/brand.ts',
      '../../../shared/task-missing.ts',
      '../../../shared/trackers.ts',
      '../mcp/mcp-command.ts',
      '../mcp/mcp-declared-config.ts',
      '../mcp/mcp-headers-helper.ts',
      '../mcp/mcp-probe.ts',
      '../mcp/mcp-tool-list.ts',
      '../project/projects.ts',
      '../workflow/workflow-task-reference.ts',
      './task-cli-read.ts',
      './task-key-admission.ts',
    ],
    'Keep tracker access in an adapter that returns evidence to the pure admission decision.',
  ),
  boundary(
    'task-cli-read-boundary',
    'orchestrator/src/dispatch/task-cli-read.ts',
    ['../workflow/task-read-port.ts'],
    'Keep task lookup adaptation in one adapter over the installed task reader.',
    ['../project/projects.ts'],
  ),
  boundary(
    'mcp-commands-boundary',
    'orchestrator/src/mcp/mcp-commands.ts',
    [
      '../../../shared/brand.ts',
      '../../../shared/process-identity.ts',
      './mcp-server-runtime.ts',
      './mcp-compatibility-record.ts',
      './mcp-probe.ts',
      './mcp-supervisor.ts',
    ],
    'Keep MCP command adapters independent of the run nucleus and the CLI: they compose concern modules for one verb and own no lifecycle.',
    ['../../../shared/mcp-server-resolver.ts'],
  ),
  boundary(
    'mcp-supervisor-boundary',
    'orchestrator/src/mcp/mcp-supervisor.ts',
    [
      '../../../shared/bounded-process.ts',
      '../../../shared/self-spawn.ts',
      './mcp-exit-status.ts',
      './mcp-supervisor-decision.ts',
    ],
    'Keep the stable MCP front independent of stores and tools: it only spawns the real server and relays framed messages.',
    ['../harness-session/harness-session-decision.ts'],
  ),
  boundary(
    'mcp-compatibility-record-boundary',
    'orchestrator/src/mcp/mcp-compatibility-record.ts',
    [
      'bun:sqlite',
      '../agent/agent-registry.ts',
      '../database/db.ts',
      '../project/projects.ts',
      './mcp-compatibility.ts',
      './mcp-probe.ts',
    ],
    'Keep stored MCP compatibility evidence behind its adapter and separate from the pure compatibility decision.',
  ),
  boundary(
    'mcp-preflight-boundary',
    'orchestrator/src/mcp/mcp-preflight.ts',
    [
      '../agent/agent-registry.ts',
      '../jobs/jobs.ts',
      '../project/projects.ts',
      '../refusal-error.ts',
      '../run/run-process.ts',
      './mcp-mode.ts',
      '../../../shared/bounded-process.ts',
      '../../../shared/refusal.ts',
    ],
    'Keep MCP preflight independent of execution, transport, routing, and mutation.',
    ['../contract/contract.ts', './mcp-compatibility.ts'],
  ),
  boundary(
    'run-mcp-attachment-record-boundary',
    'orchestrator/src/run/run-mcp-attachment-record.ts',
    ['../database/db.ts', '../events.ts', '../mcp/mcp-preflight.ts', './run-mcp-attachment.ts'],
    'Keep final worker MCP evidence with the attachment adapter and separate from grammar enforcement.',
  ),
  boundary(
    'run-mcp-grammar-boundary',
    'orchestrator/src/run/run-mcp-grammar.ts',
    [
      '../mcp/mcp-compatibility.ts',
      '../mcp/mcp-preflight.ts',
      '../mcp/mcp-probe.ts',
      './run-prelaunch-refusal.ts',
    ],
    'Keep the grammar backstop dependent on the pure compatibility ruling and the shared unstarted-run refusal.',
  ),
  boundary(
    'run-prelaunch-refusal-boundary',
    'orchestrator/src/run/run-prelaunch-refusal.ts',
    [
      '../database/db.ts',
      '../recipe/recipe-executable-preflight.ts',
      '../resources/resource-ownership.ts',
      '../sandbox/project-mcp-preflight.ts',
      '../sandbox/sandbox-writable-roots.ts',
      './run-startup-failure.ts',
    ],
    'Keep unstarted-run refusal as the single owner of its failure write and teardown.',
  ),
]
