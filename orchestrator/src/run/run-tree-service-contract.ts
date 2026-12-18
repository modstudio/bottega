// concern: bind a run's recorded service declarations into its worker contract

import { bindTreeServiceInstruction } from '../contract/contract.ts'
import { trackedRecipeServiceInstruction } from '../recipe/tracked-recipe.ts'

export function bindRecordedTreeServiceInstruction(prompt: string, runId: string): string {
  return bindTreeServiceInstruction(prompt, trackedRecipeServiceInstruction(runId))
}
