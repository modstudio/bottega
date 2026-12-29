export const runResumeModuleSpecs = [
  {
    file: 'orchestrator/src/run/run-base-resolution.ts',
    allowed: [
      'bun:sqlite',
      '../database/db.ts',
      '../git/git-environment.ts',
      '../worktree/trunk-base-choice.ts',
      './run-project-context.ts',
    ],
  },
  {
    file: 'orchestrator/src/run/resume-tree.ts',
    allowed: ['../../../shared/shell-quote.ts'],
  },
  {
    file: 'orchestrator/src/run/resume-origin.ts',
    allowed: [
      '../../../shared/bounded-process.ts',
      '../git/git-environment.ts',
      '../lineage/lineage-git.ts',
      './resume-tree.ts',
    ],
  },
  {
    file: 'orchestrator/src/run/chain-tree-attach.ts',
    allowed: [],
  },
  {
    file: 'orchestrator/src/run/chain-database-guard.ts',
    allowed: [
      '../../../shared/brand.ts',
      'node:fs',
      '../database/db.ts',
      '../git/git-environment.ts',
      '../recipe/recipe-snapshot.ts',
    ],
  },
  {
    file: 'orchestrator/src/run/chain-tree-service.ts',
    allowed: [
      '../../../shared/brand.ts',
      'node:fs',
      '../database/db.ts',
      '../git/checkout-identity.ts',
      '../git/git-environment.ts',
      '../lifecycle/tree-creation-admission.ts',
      '../lineage/lineage-git.ts',
      '../project/project-lock.ts',
      '../project/projects.ts',
      '../worktree/worktree-lifecycle.ts',
      '../worktree/worktree-types.ts',
      './chain-database-guard.ts',
      './chain-tree-attach.ts',
      './held-branch-remedy.ts',
      './resume-origin.ts',
      './resume-tree.ts',
    ],
  },
  {
    file: 'orchestrator/src/run/run-tree-admission.ts',
    allowed: [
      '../lifecycle/tree-creation-admission.ts',
      '../project/projects.ts',
      '../record/record-attribution.ts',
      './branch-owner-guard.ts',
      './run-claim-inheritance.ts',
      './run-options.ts',
      './run-resume-kind.ts',
    ],
  },
  {
    file: 'orchestrator/src/run/run-resume-kind.ts',
    allowed: [],
  },
  {
    file: 'orchestrator/src/run/continuation-message.ts',
    allowed: [
      'node:crypto',
      '../../../shared/brand.ts',
      '../../../shared/refusal.ts',
      '../refusal-error.ts',
    ],
  },
  {
    file: 'orchestrator/src/run/checkpoint-resume-context.ts',
    allowed: ['../../../shared/git.ts'],
  },
  {
    file: 'orchestrator/src/run/continuation-checkpoint-context.ts',
    allowed: ['bun:sqlite', './checkpoint.ts', './resume-tree.ts', './run-resume-kind.ts'],
  },
  {
    file: 'orchestrator/src/run/continuation-checkout.ts',
    allowed: [],
  },
  {
    file: 'orchestrator/src/run/continuation-checkout-service.ts',
    allowed: ['../project/projects.ts', './continuation-checkout.ts', './run-tree-admission.ts'],
  },
  {
    file: 'orchestrator/src/run/continuation-provision-decision.ts',
    allowed: [],
  },
  {
    file: 'orchestrator/src/run/continuation-provision-service.ts',
    allowed: [
      '../../../shared/brand.ts',
      '../project/projects.ts',
      '../worktree/worktree-seed.ts',
      './continuation-provision-decision.ts',
      './continuation-tree-decision.ts',
      './continuation-tree-service.ts',
    ],
  },
  {
    file: 'orchestrator/src/run/continuation-tree-decision.ts',
    allowed: [],
  },
  {
    file: 'orchestrator/src/run/continuation-tree-service.ts',
    allowed: ['node:fs', '../git/git-environment.ts', './continuation-tree-decision.ts'],
  },
] as const
