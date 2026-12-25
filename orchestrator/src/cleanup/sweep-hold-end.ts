// concern: cleanup hold end

/** Every retention ruling names either who owns the folder or the time at which it ends. */
export type SweepHoldEnd =
  | { owner: string; expiresAt?: never }
  | { expiresAt: string; owner?: never }
