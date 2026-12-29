// concern: architecture-manifest
export const hubCommandSpaceModules = [
  {
    file: 'hub/src/record-command-space.ts',
    allowed: [
      '../../shared/command-space.ts',
      '../../shared/record-remedies.ts',
      '../../shared/record-session.ts',
      '../../shared/record-space-membership.ts',
      '../../shared/record-write-space.ts',
      './hosted-write-mode.ts',
      './projects.ts',
      './record-client.ts',
    ],
  },
  {
    file: 'hub/src/task-command-space.ts',
    allowed: [
      '../../shared/command-space.ts',
      '../../shared/hosted-url.ts',
      '../../shared/record-id.ts',
      './hosted-write-mode.ts',
      './projects.ts',
      './record-command-space.ts',
      './task.ts',
      './task-client.ts',
      './task-document-hosted.ts',
      './task-document-inventory.ts',
      './task-document-label.ts',
      './task-hosted-record.ts',
      './task-identity.ts',
    ],
  },
  {
    file: 'hub/src/note-command-space.ts',
    allowed: [
      '../../shared/hosted-url.ts',
      '../../shared/note-label.ts',
      '../../shared/reference.ts',
      '../../shared/reference-refusal.ts',
      './hosted-write-mode.ts',
      './note-client.ts',
      './note-hosted-record.ts',
      './note-read.ts',
      './note-row.ts',
      './record-command-space.ts',
    ],
  },
]
