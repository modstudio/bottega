// concern: shared
/** Decides what a set of observations proves about the obligations a step owes. */

export type ObservationState = 'witnessed' | 'absent' | 'unreadable' | 'untimed' | 'contradicted'

export type Observation = { obligation: string; state: ObservationState; detail?: string }

export type Proof =
  | { kind: 'proved' }
  | { kind: 'owed-nothing'; declaredBy: string }
  | { kind: 'refuted'; obligation: string; detail: string }
  | { kind: 'unproven'; missing: string[]; remedy: string }

type ProofInput = {
  obligations: readonly string[]
  declaredEmptyBy?: string
  observations: readonly Observation[]
  remedy: string
}

/** The one conversion from a proof to a pass: only proof, or a declared nothing owed, passes. */
export function proofPasses(proof: Proof): boolean {
  return proof.kind === 'proved' || proof.kind === 'owed-nothing'
}

export function decideProof(input: ProofInput): Proof {
  const declared = new Set(input.obligations)
  const relevant = input.observations.filter((entry) => declared.has(entry.obligation))
  const contradicted = relevant.find((entry) => entry.state === 'contradicted')
  if (contradicted)
    return {
      kind: 'refuted',
      obligation: contradicted.obligation,
      detail: contradicted.detail ?? contradicted.obligation,
    }
  if (input.obligations.length === 0)
    return input.declaredEmptyBy
      ? { kind: 'owed-nothing', declaredBy: input.declaredEmptyBy }
      : { kind: 'unproven', missing: [], remedy: input.remedy }
  const witnessed = new Set(
    relevant.filter((entry) => entry.state === 'witnessed').map((entry) => entry.obligation),
  )
  const missing = input.obligations.filter((obligation) => !witnessed.has(obligation))
  return missing.length ? { kind: 'unproven', missing, remedy: input.remedy } : { kind: 'proved' }
}
