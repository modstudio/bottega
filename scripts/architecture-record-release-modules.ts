// concern: architecture-manifest
/** Hosted release record client modules. */
export const recordReleaseModules = [
  {
    file: 'orchestrator/src/record/record-api-client-releases.ts',
    allowed: ['zod', 'orchestrator/src/record/record-api-client.ts'],
  },
] as const
