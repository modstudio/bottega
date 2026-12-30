// concern: doctrine destination shared by command adapters
import { explicitCommandSpace, requiredHostedCommandSpace } from '../record/record-command-space.ts'
import { readLiveCatalogue } from '../record/record-live-catalogue.ts'
import { addDoctrineRule, listDoctrineRules, retireDoctrineRule } from './porting.ts'

export async function readCommandDoctrine(all: boolean) {
  const space = await explicitCommandSpace()
  return space
    ? readLiveCatalogue('port', space, (database, spaceId) =>
        listDoctrineRules(all, database, spaceId),
      )
    : listDoctrineRules(all)
}

export async function addCommandDoctrine(number: number, title: string, body: string) {
  return addDoctrineRule(number, title, body, await requiredHostedCommandSpace('port doctrine add'))
}

export async function retireCommandDoctrine(number: number) {
  const space = await explicitCommandSpace()
  const destination = space?.spaceId ?? (await requiredHostedCommandSpace('port doctrine retire'))
  return space
    ? readLiveCatalogue('port', space, (database) =>
        retireDoctrineRule(number, destination, undefined, database),
      )
    : retireDoctrineRule(number, destination)
}
