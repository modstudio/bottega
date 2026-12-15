// concern: architecture-manifest
/** Ratchet module allowlists shared by the gate and orchestrator. */

export const ratchetModules = [
  {
    file: 'orchestrator/src/commands/ratchet.ts',
    allowed: [
      '../../../shared/brand.ts',
      '../../../shared/cli-repeat-guard.ts',
      'commander',
      '../ratchet/ratchet-service.ts',
    ],
  },
  {
    file: 'orchestrator/src/ratchet/ratchet-service.ts',
    allowed: [
      'node:fs',
      'node:os',
      'node:path',
      '../../../shared/change-view.ts',
      '../../../shared/git.ts',
      '../../../shared/ratchet.ts',
      '../gate/gate-decision.ts',
      '../lineage/lineage-git.ts',
      '../project/projects.ts',
      './biome-adapter.ts',
      './php-report-adapters.ts',
      './ratchet-plan.ts',
      './ratchet-visibility.ts',
      '../../../shared/bounded-process.ts',
    ],
  },
  {
    file: 'orchestrator/src/ratchet/ratchet-visibility.ts',
    allowed: [],
  },
  {
    file: 'orchestrator/src/ratchet/biome-adapter.ts',
    allowed: ['../../../shared/ratchet.ts'],
  },
  {
    file: 'orchestrator/src/ratchet/biome-adapter.test.ts',
    allowed: ['bun:test', './biome-adapter.ts'],
  },
  {
    file: 'orchestrator/src/ratchet/php-report-adapters.ts',
    allowed: ['node:path', '../../../shared/ratchet.ts'],
  },
  {
    file: 'orchestrator/src/ratchet/php-report-adapters.test.ts',
    allowed: ['bun:test', './php-report-adapters.ts'],
  },
  {
    file: 'orchestrator/src/commands/ratchet.test.ts',
    allowed: ['../../../shared/brand.ts', 'bun:test', 'commander', './ratchet.ts'],
  },
  {
    file: 'orchestrator/src/ratchet/ratchet-plan.ts',
    allowed: ['../../../shared/change-view.ts'],
  },
  {
    file: 'orchestrator/src/ratchet/ratchet-plan.test.ts',
    allowed: ['bun:test', '../../../shared/change-view.ts', './ratchet-plan.ts'],
  },
] as const
