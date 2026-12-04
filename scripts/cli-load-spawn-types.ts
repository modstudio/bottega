export type CliLoadSpawn = {
  argv: string[]
  module: string
  origin: string | null
}

declare global {
  var __bottegaCliLoadModule: string | undefined
  var __bottegaCliLoadSpawns: CliLoadSpawn[] | undefined
}
