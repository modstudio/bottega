/** Registered compatibility shims that must never be cited as an operator remedy. */
export const RETIRED_COMMAND_WORDS = [
  'credential delete',
  'credential list',
  'credential prefer',
  'credential reach',
  'credential resolve',
  'credential set',
  'machine config secret delete',
  'machine config secret list',
  'machine config secret run',
  'machine config secret set',
] as const
