// concern: architecture-manifest
/** Spare-hands lane allowlists, kept beside the root manifest so it stays within its file ceiling. */
import { dirname, normalize } from 'node:path'

type SpareModule = { file: string; allowed: string[] }

const module = (file: string, allowed: string[]): SpareModule => ({
  file,
  allowed: allowed.map((target) =>
    target.startsWith('.') ? normalize(`${dirname(file)}/${target}`) : target,
  ),
})

export const spareModules: SpareModule[] = [
  module('orchestrator/src/spare/spare-decisions.ts', [
    '../../../shared/docs.ts',
    '../contract/contract-reply.ts',
    '../contract/contract-reply-validator.ts',
    '../failure/failure.ts',
  ]),
  module('orchestrator/src/spare/spare-runner.ts', [
    '../../../shared/write-shape.ts',
    'node:fs',
    '../../../shared/brand.ts',
    '../../../shared/git.ts',
    '../../../shared/machine-config.ts',
    '../../../shared/reference.ts',
    '../../../shared/self-spawn.ts',
    '../agent/agent-registry.ts',
    '../database/db.ts',
    '../doc/doc-authoritative-read.ts',
    '../doc/doc-checked-against-service.ts',
    '../mcp/hub-notes.ts',
    '../project/projects.ts',
    '../workflow/task-read-port.ts',
    './spare-decisions.ts',
  ]),
]
