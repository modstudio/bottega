// concern: shared connection schema invariant
/** The invariant every refusal to write through a stale store handle states. */

export const CONNECTION_SCHEMA_INVARIANT = 'A process writes only the schema version it opened.'
