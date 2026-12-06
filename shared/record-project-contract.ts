import { z } from 'zod'

/** The additive wire contract returned by GET /v1/projects. */
export const RecordProjectSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  spaceName: z.string(),
  name: z.string(),
  keyPrefixes: z.array(z.string()),
  stack: z.string().nullable(),
  managedContext: z.boolean(),
  repository: z.string().nullable().optional(),
  landingBranch: z.string().nullable(),
  color: z.string().nullable(),
  colorDark: z.string().nullable(),
  revision: z.number().int().positive().optional(),
  retiredAt: z.string().nullable(),
  canon: z.boolean().optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
})

export const RecordProjectsSchema = z.array(RecordProjectSchema)
export const RecordProjectsPageSchema = z.object({
  items: RecordProjectsSchema,
  nextCursor: z.string().nullable(),
})

export type RecordProject = z.infer<typeof RecordProjectSchema>
export type RecordProjectsPage = z.infer<typeof RecordProjectsPageSchema>
