export const hubTaskShapeModuleSpecs = [
  {
    file: 'hub/src/task-shape-check.ts',
    allowed: [
      '../../shared/brand.ts',
      '../../shared/task-shape.ts',
      '../../shared/task-writing-guide.ts',
      './refusal-pass-port.ts',
      './task-document-role.ts',
      './task-document-types.ts',
    ],
  },
  {
    file: 'hub/src/task-shape-report.ts',
    allowed: [
      '../../shared/task-shape.ts',
      '../../shared/tracker-status-category.ts',
      './task-row.ts',
      './task-document-types.ts',
    ],
  },
  {
    file: 'hub/src/task-shape-read.ts',
    allowed: [
      '../../shared/task-shape.ts',
      '../../shared/tracker-status-category.ts',
      '../../shared/trackers.ts',
      './mcp.ts',
      './projects.ts',
      './task-row.ts',
      './task-shape-report.ts',
      './tracker-connection.ts',
    ],
  },
  { file: 'hub/src/task-shape-range.ts', allowed: [] },
  {
    file: 'hub/src/task-shape-complete-reads.ts',
    allowed: [
      'node:fs',
      'node:path',
      'zod',
      '../../shared/state-directory.ts',
      './task-shape-range.ts',
    ],
  },
  {
    file: 'hub/src/task-shape-run.ts',
    allowed: [
      './task-command-space.ts',
      './task-shape-range.ts',
      './task-shape-read.ts',
      './task-shape-complete-reads.ts',
      './task-shape-report.ts',
    ],
  },
]
