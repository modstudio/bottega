export const cleanupOrphanBoundarySpecs = [
  {
    name: 'cleanup-sweep-orphan-archive-boundary',
    file: 'orchestrator/src/cleanup/cleanup-sweep-orphan-archive.ts',
    allowed: [
      'node:fs',
      '../close/tree-keep.ts',
      '../close/tree-process-cwd-hold.ts',
      '../project/projects.ts',
      '../resources/resource-ownership.ts',
      '../workflow/workflow-cursor-worktrees.ts',
      '../worktree/worktree-attribution.ts',
      './cleanup.ts',
      './cleanup-sweep-orphan-claims.ts',
      './cleanup-sweep-orphan-candidate.ts',
      './stray-worktree-inventory.ts',
    ],
    typeOnlyAllowed: ['bun:sqlite', '../worktree/worktree-types.ts'],
    reason:
      'Keep expiring orphan archival behind one adapter that rechecks every tree holder under the cleanup lock.',
  },
] as const
