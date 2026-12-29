// concern: canon command space
/** Checks the CLI owner while leaving canon composition to its existing services. */
import { requestedSpace } from '../../../shared/command-space.ts'
import { RECORD_PERSONAL_SPACE_REMEDY } from '../../../shared/record-remedies.ts'
import { projectAt } from '../project/projects.ts'
import { recordApiClient } from '../record/record-api-client.ts'
import {
  checkCommandNamedSpace,
  checkCommandProjectSpace,
  commandSpaceProjects,
  explicitCommandSpace,
} from '../record/record-command-space.ts'

type Flags = { has(name: string): boolean; flag(name: string): string | undefined }

export async function checkCanonCommandOwner(flags: Flags, cwd: string) {
  if (requestedSpace() === undefined) return
  if (flags.has('user')) {
    const personal = (await recordApiClient().whoami()).personalSpaceId
    if (!personal) throw new Error(RECORD_PERSONAL_SPACE_REMEDY)
    await checkCommandNamedSpace(personal)
    return
  }
  await checkCommandProjectSpace(flags.flag('project') ?? projectAt(flags.flag('cwd') ?? cwd))
}

export async function canonCommandProjects(flags: Flags) {
  const project = flags.flag('project')
  if (project) await checkCommandProjectSpace(project)
  return commandSpaceProjects()
}

export const selectedCanonSpace = explicitCommandSpace
