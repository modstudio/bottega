import type { PublicCommandInvocation } from '../shared/commander-public-path.ts'
import { installationVersionText } from '../shared/install-root.ts'
import { dispatchBinary } from './dispatch.ts'
import type { LeadingOverrideFlags } from './override-flags.ts'
import { installCliRefusalPass } from './refusal-pass-adapter.ts'
import { installCliProjectRegisterReader, installCliTaskReader } from './task-read-adapter.ts'
import { dispatchWorkerRecordRead } from './worker-record-read.ts'

// Each entry loads its owner only when called, so a call to one program never pays for another.
const entries = {
  orch: async (argv: string[], invocation?: PublicCommandInvocation) => {
    await installCliTaskReader()
    return (await import('../orchestrator/src/cli/orch.ts')).main(argv, invocation)
  },
  hub: async (argv: string[], invocation?: PublicCommandInvocation) => {
    await installCliProjectRegisterReader()
    await installCliRefusalPass()
    return (await import('../hub/src/cli.ts')).main(argv, invocation)
  },
  orchOutbox: async (input: { limit: number; after: number }) =>
    (await import('../orchestrator/src/cli/orch.ts')).outboxEntries(input.limit, input.after),
  hubOutbox: async (input: { limit: number; after: string | null }) =>
    (await import('../hub/src/cli.ts')).outboxEntries(input.limit, input.after),
  hubOutboxSummaryLines: async (rows: readonly Record<string, unknown>[]) =>
    (await import('../hub/src/cli.ts')).outboxSummaryLines(rows),
  orchStorage: async () => (await import('../orchestrator/src/cli/orch.ts')).tableStorageEntries(),
  hubStorage: async () => (await import('../hub/src/cli.ts')).tableStorageEntries(),
  applyOverrideFlags: async (flags: LeadingOverrideFlags) => {
    await installCliTaskReader()
    const [{ applyOverrideFlags }, { db }, { registerStandardRuntime }] = await Promise.all([
      import('../orchestrator/src/refusal-override/refusal-override-pass.ts'),
      import('../orchestrator/src/database/db.ts'),
      import('../orchestrator/src/runtime/runtime-registration.ts'),
    ])
    // The override request reads the store, and a writable open refuses until the hooks exist.
    registerStandardRuntime()
    await applyOverrideFlags(flags, db)
  },
  runExec: async (argv: string[]) =>
    (await import('../orchestrator/src/run/exec.ts')).main(argv, {
      installTaskReader: installCliTaskReader,
    }),
  askProxy: async (argv: string[]) =>
    (await import('../orchestrator/src/ask/ask-proxy.ts')).runAskProxy(argv),
  retrievalSearch: async (argv: string[]) =>
    (await import('../retrieval/src/search-cli.ts')).main(argv),
  checkAttribution: async (argv: string[]) =>
    (await import('../orchestrator/src/check/check-attribution.ts')).checkAttributionMain(argv),
  schemaCheck: async () =>
    (await import('../orchestrator/src/check/check-strict-schema.ts')).checkStrictSchemaMain(),
  rungRunner: (argv: string[]) =>
    import('../orchestrator/src/release/release-rung-runner.ts').then(({ runReleaseRung }) =>
      runReleaseRung(argv),
    ),
  keylessCursorIdleAdmission: async (action: 'task new') => {
    await installCliTaskReader()
    return (await import('../orchestrator/src/cli/orch.ts')).keylessCursorIdleAdmission(action)
  },
}

const argv = process.argv.slice(2)
process.exitCode =
  (await dispatchWorkerRecordRead(argv)) ??
  (await dispatchBinary(argv, entries, () => installationVersionText(import.meta.dir, process.env)))
