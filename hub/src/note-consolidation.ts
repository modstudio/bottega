// concern: note consolidation
/** Caps the ranked classes by mapping every proposed class name onto a seed, a shared group or none. */

import { z } from 'zod'
import type { NoteProposal, SeedClass } from './note-curation-decisions.ts'
import { type CuratorRunReply, dispatchNoteConsolidation } from './note-curator-orch.ts'

/** The most ranked classes one evaluation may print, seeds included. */
export const NOTE_CLASS_GROUP_CAP = 15

const ConsolidationReplySchema = z
  .object({
    mappings: z.array(
      z
        .object({
          name: z.string().min(1),
          kind: z.enum(['seed', 'group', 'none']),
          value: z.string(),
          definition: z.string(),
        })
        .strict(),
    ),
  })
  .strict()

type ConsolidationEntry = z.infer<typeof ConsolidationReplySchema>['mappings'][number]

export type ConsolidationVerdict =
  | { ok: true; mappings: ConsolidationEntry[] }
  | { ok: false; reason: string }

export type NoteConsolidation = {
  /** Why the mapping was not applied, or null when it was applied or nothing needed mapping. */
  stopped: string | null
  mappings: ConsolidationEntry[]
}

/** Judges a reply against the proposed names; a refusal leaves no partial mapping to use. */
export function validateConsolidation(input: {
  names: readonly string[]
  seed: readonly SeedClass[]
  cap: number
  reply: unknown
}): ConsolidationVerdict {
  const parsed = ConsolidationReplySchema.safeParse(input.reply)
  if (!parsed.success) return { ok: false, reason: 'the reply does not match its schema' }
  const mappings = parsed.data.mappings
  const wanted = new Set(input.names)
  const seen = new Set<string>()
  for (const { name } of mappings) {
    if (seen.has(name)) return { ok: false, reason: `the reply maps ${name} more than once` }
    seen.add(name)
  }
  const missing = input.names.filter((name) => !seen.has(name))
  if (missing.length)
    return { ok: false, reason: `the reply leaves ${missing.length} proposed names unmapped` }
  const entries = mappings.filter(({ name }) => wanted.has(name))
  const seedCodes = new Set(input.seed.map(({ code }) => code))
  const unknownSeed = entries.find(({ kind, value }) => kind === 'seed' && !seedCodes.has(value))
  if (unknownSeed)
    return {
      ok: false,
      reason: `the reply names seed code ${unknownSeed.value}, which is not in the seed`,
    }
  const groups = new Set(
    entries
      .filter(({ kind }) => kind === 'group')
      .map(({ value }) => value.trim().toLocaleLowerCase('en-US')),
  )
  if (groups.has('')) return { ok: false, reason: 'the reply names a group with an empty name' }
  if (seedCodes.size + groups.size > input.cap)
    return {
      ok: false,
      reason: `the reply yields ${seedCodes.size + groups.size} classes, over the cap of ${input.cap}`,
    }
  return { ok: true, mappings: entries }
}

/** Ranks proposals under their mapped target; a name mapped to none is dropped from the ranking. */
function applyConsolidation(
  proposals: readonly NoteProposal[],
  mappings: readonly ConsolidationEntry[],
): NoteProposal[] {
  const byName = new Map(mappings.map((entry) => [entry.name, entry]))
  const groupDefinition = new Map<string, string>()
  for (const { kind, value, definition } of mappings) {
    const key = value.trim().toLocaleLowerCase('en-US')
    if (kind === 'group' && definition.trim() && !groupDefinition.has(key))
      groupDefinition.set(key, definition.trim())
  }
  return proposals.flatMap((proposal): NoteProposal[] => {
    if ('seed' in proposal.class) return [proposal]
    const entry = byName.get(proposal.class.proposed.name)
    if (!entry || entry.kind === 'none') return []
    if (entry.kind === 'seed') return [{ ...proposal, class: { seed: entry.value } }]
    const name = entry.value.trim()
    return [
      {
        ...proposal,
        class: {
          proposed: {
            name,
            definition: groupDefinition.get(name.toLocaleLowerCase('en-US')) ?? name,
          },
        },
      },
    ]
  })
}

function proposedClassCounts(
  proposals: readonly NoteProposal[],
): Map<string, { count: number; definition: string }> {
  const counts = new Map<string, { count: number; definition: string }>()
  for (const { class: proposed } of proposals)
    if ('proposed' in proposed) {
      const { name, definition } = proposed.proposed
      const existing = counts.get(name)
      counts.set(name, {
        count: (existing?.count ?? 0) + 1,
        definition: existing?.definition || definition.trim(),
      })
    }
  return counts
}

function consolidationPrompt(
  counts: ReadonlyMap<string, { count: number; definition: string }>,
  seed: readonly SeedClass[],
  cap: number,
): string {
  const vocabulary = seed.map(({ code, name, definition }) => `- ${code}: ${name} — ${definition}`)
  const names = [...counts].map(
    ([name, { count, definition }]) => `- ${name} — ${definition} (${count} notes)`,
  )
  const room = cap - seed.length
  return `Group the proposed defect class names below by shared repair strategy: names whose notes are fixed by the same root change belong together. Prefer a seed class over a new group when it fits. Map every proposed name exactly once: kind seed with value the seed code, kind group with value a new group name and definition one line (reuse the same group name and definition for every member), or kind none for a name that is not a defect class. Seed classes plus distinct new groups are capped at ${cap}, leaving room for ${room} distinct new groups. Return only the schema-bound reply.\n\nSeed classes:\n${vocabulary.join('\n')}\n\nProposed names:\n${names.join('\n')}`
}

type Dispatch = (cwd: string, prompt: string) => Promise<CuratorRunReply>

/** Maps every proposed class name, retrying one refused reply; failure keeps no mapping. */
export async function consolidateProposedClasses(
  cwd: string,
  proposals: readonly NoteProposal[],
  seed: readonly SeedClass[],
  dispatch: Dispatch = dispatchNoteConsolidation,
  cap: number = NOTE_CLASS_GROUP_CAP,
): Promise<NoteConsolidation & { proposals: NoteProposal[] }> {
  const counts = proposedClassCounts(proposals)
  if (counts.size === 0) return { stopped: null, mappings: [], proposals: [...proposals] }
  const seedOnly = proposals.filter(({ class: proposed }) => 'seed' in proposed)
  if (seed.length >= cap)
    return {
      stopped: `the class epic holds ${seed.length} open classes, at or over the cap of ${cap}; close or merge classes under the epic before consolidation can run`,
      mappings: [],
      proposals: seedOnly,
    }
  try {
    const prompt = consolidationPrompt(counts, seed, cap)
    const { reply } = await dispatch(cwd, prompt)
    let verdict = validateConsolidation({ names: [...counts.keys()], seed, cap, reply })
    if (!verdict.ok) {
      const retried = await dispatch(
        cwd,
        `${prompt}\n\nCorrection: the previous reply was refused because ${verdict.reason}. Return a corrected schema-bound reply.`,
      )
      verdict = validateConsolidation({
        names: [...counts.keys()],
        seed,
        cap,
        reply: retried.reply,
      })
      if (!verdict.ok) return { stopped: verdict.reason, mappings: [], proposals: seedOnly }
    }
    return {
      stopped: null,
      mappings: verdict.mappings,
      proposals: applyConsolidation(proposals, verdict.mappings),
    }
  } catch (cause) {
    return {
      stopped: cause instanceof Error ? cause.message : String(cause),
      mappings: [],
      proposals: seedOnly,
    }
  }
}
