// concern: bind a run's recorded service declarations into its worker contract

import {
  bindTreeServiceInstruction,
  renderTreeServiceInstruction,
} from '../contract/contract.ts'
import { trackedRecipeServiceFacts } from '../recipe/tracked-recipe.ts'

export function bindRecordedTreeServiceInstruction(prompt: string, runId: string): string {
  return bindTreeServiceInstruction(
    prompt,
    renderTreeServiceInstruction(trackedRecipeServiceFacts(runId)),
  )
}
