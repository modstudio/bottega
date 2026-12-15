export type CannotTell = {
  kind: 'cannot-tell'
  reason: string
  establishingCommand: string
}

export type AncestryAnswer = { kind: 'yes' } | { kind: 'no' } | CannotTell

export type ForkPointAnswer = { kind: 'found'; commit: string } | { kind: 'unrelated' } | CannotTell
