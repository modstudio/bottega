// concern: architecture-manifest
/** Hosted/local record-cache module allowlists. */

import { dirname, normalize } from 'node:path'

const module = (file: string, allowed: string[]) => ({
  file,
  allowed: allowed.map((target) =>
    target.startsWith('.') ? normalize(`${dirname(file)}/${target}`) : target,
  ),
})

export const recordCacheModules = [
  module('orchestrator/src/record/record-cache-counts-contract.ts', []),
  module('orchestrator/src/record/record-cache-ownership.ts', [
    '../../../shared/record-write-space.ts',
    '../doc/doc-write-allowed.ts',
  ]),
  module('orchestrator/src/record/record-cache-doc-deferrals.ts', [
    '../../../shared/brand.ts',
    '../../../shared/refusal.ts',
    './record-doc-list-shape.ts',
  ]),
  module('orchestrator/src/record/record-api-client-counts.ts', [
    './record-api-client-paths.ts',
    './record-cache-counts-contract.ts',
  ]),
  module('orchestrator/src/record/record-cache-counts.ts', [
    '../../../shared/record/tenant.ts',
    '../doc/doc-write-allowed.ts',
    './record-api-doc-tenant.ts',
    './record-cache-counts-contract.ts',
    './record-pool.ts',
  ]),
  module('orchestrator/src/record/record-cache-parity.ts', [
    'bun:sqlite',
    '../../../shared/brand.ts',
    '../../../shared/record-remedies.ts',
    './record-api-client.ts',
    './record-api-client-response.ts',
    './record-auth.ts',
    './record-cache.ts',
    './record-cache-counts-contract.ts',
    './record-cache-ownership.ts',
    './record-doctor-check.ts',
  ]),
  module('orchestrator/src/record/record-doc-owner-report.ts', [
    '../../../shared/brand.ts',
    '../../../shared/record-remedies.ts',
    '../../../shared/record-write-space.ts',
    '../doc/doc-write-allowed.ts',
    './record-cache-ownership.ts',
  ]),
  module('orchestrator/src/record/record-doc-owner-report-gather.ts', [
    'bun:sqlite',
    '../../../shared/record-space-membership.ts',
    '../../../shared/record-write-space.ts',
    '../project/declared-record-space.ts',
    '../project/projects.ts',
    './record-api-client.ts',
    './record-cache-doc-owner-rows.ts',
    './record-doc-owner-report.ts',
  ]),
  module('orchestrator/src/record/record-doctor-doc-owners.ts', [
    'bun:sqlite',
    '../../../shared/brand.ts',
    './record-doc-owner-report.ts',
    './record-doc-owner-report-gather.ts',
    './record-doctor-check.ts',
  ]),
  module('orchestrator/src/record/record-cache-doc-owner-rows.ts', [
    'bun:sqlite',
    './record-doc-owner-report.ts',
  ]),
  module('orchestrator/src/record/record-doc-owner-command.ts', [
    'bun:sqlite',
    '../database/db.ts',
    './record-doc-owner-report.ts',
    './record-doc-owner-report-gather.ts',
  ]),
  module('orchestrator/src/record/record-doc-owner-repair-decision.ts', [
    '../../../shared/docs.ts',
    '../doc/doc-write-allowed.ts',
  ]),
  module('orchestrator/src/record/record-doc-owner-repair.ts', [
    'bun:sqlite',
    '../../../shared/brand.ts',
    '../../../shared/docs.ts',
    '../../../shared/record-space-membership.ts',
    '../../../shared/record-space-request.ts',
    '../doc/doc-hosted-client.ts',
    '../doc/doc-write-allowed.ts',
    './record-api-client.ts',
    './record-auth.ts',
    './record-doc-owner-repair-decision.ts',
    './record-doc-owner-report-gather.ts',
    './record-doc-owner-report.ts',
  ]),
  module('orchestrator/src/record/record-doc-owner-repair-command.ts', [
    'bun:sqlite',
    '../database/db.ts',
    './record-doc-owner-repair.ts',
  ]),
]
