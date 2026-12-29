// concern: architecture-manifest
/** Canon module allowlists, kept beside the root manifest so it stays within its file ceiling. */
import { dirname, normalize } from 'node:path'
import { canonMirrorDecisionBoundarySpecs } from './architecture-canon-boundaries.ts'

type CanonModule = { file: string; allowed: string[] }
const module = (file: string, allowed: string[]): CanonModule => ({
  file,
  allowed: allowed.map((target) =>
    target.startsWith('.') ? normalize(`${dirname(file)}/${target}`) : target,
  ),
})

export const canonModules: CanonModule[] = [
  ...canonMirrorDecisionBoundarySpecs.map((spec) =>
    module(spec.file, [...spec.allowed, ...spec.typeOnlyAllowed]),
  ),
  module('orchestrator/src/canon/canon-refusals.ts', [
    '../../../shared/brand.ts',
    '../../../shared/refusal.ts',
    '../refusal-error.ts',
    './canon-empty-store-refusal.ts',
  ]),
  module('orchestrator/src/canon/user-canon-home-refusals.ts', [
    '../../../shared/brand.ts',
    '../../../shared/refusal.ts',
    '../refusal-error.ts',
  ]),
  module('orchestrator/src/canon/canon-mirror-pull-request.ts', ['./canon-mirror-port.ts']),
  module('orchestrator/src/canon/canon-mirror-checkout.ts', [
    'node:fs',
    '../../../shared/git.ts',
    '../git/git-environment.ts',
    '../project/project-lock.ts',
    '../run/synthetic-lifecycle-job.ts',
    '../system-checkout/system-checkout.ts',
    '../worktree/worktree-attribution.ts',
    './canon-mirror-leftover.ts',
  ]),
  module('orchestrator/src/canon/canon-mirror-port.ts', [
    '../close/close-out.ts',
    '../close/close-out-preparation.ts',
    '../project/projects.ts',
    '../run/run-lease.ts',
    './canon-mirror-authoritative-snapshot.ts',
    './canon-mirror-merge-decision.ts',
  ]),
  module('orchestrator/src/canon/pack-content.ts', [
    '../../../shared/canon-frontmatter.ts',
    './canon-hydrate.ts',
    './canon-lint.ts',
  ]),
  module('orchestrator/src/doc/canon-removal.ts', [
    '../canon/canon-files.ts',
    '../canon/canon-hydrate.ts',
    '../canon/canon-write-gate.ts',
    '../project/projects.ts',
    '../workflow/workflow-tree-store.ts',
    './doc-read-store.ts',
    './doc-write-allowed.ts',
  ]),
]
