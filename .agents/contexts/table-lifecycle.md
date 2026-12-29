---
description: Table lifecycle and identity-state classification rules
paths:
  - shared/record/**
  - scripts/identity-state-classes.ts
  - shared/identity-state-classes.ts
  - scripts/check-identity-inventory.ts
  - orchestrator/migrations/**
---

# Table lifecycle

Every table declares a lifecycle: what it is, where its authoritative copy
lives, how long each copy is kept and what removes it. Tables declare
`hosted`, `synced` or `machine` in
`scripts/identity-state-classes.ts` or `shared/identity-state-classes.ts`, machine ones naming the user's ruling;
`scripts/check-identity-inventory.ts` enforces both. Doc-store records
`design-machine-hosted-seam` and `design-data-lifecycle` hold detail.

## Declare every drop in a local migration

An orchestrator migration that drops a table or column declares it in the
`drops` list of its journal entry. A drop that loses data carries one read-only
query counting the live rows that still depend on it and the remedy that clears
them; the migration is refused while that count is above zero or cannot be read.
A table rebuilt with its rows declares `rebuilt` instead. Never put a drop in a
backfill block, which runs again on every migrate, after the check.
`scripts/check-migration-drops.ts` enforces the declarations, and
`bottega machine migrate --dry-run` shows each pending count.
