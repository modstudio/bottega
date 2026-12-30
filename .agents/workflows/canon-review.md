---
title: Review the canon
arguments:
  - name: scope
    required: false
    description: A path or topic that limits the review to that area and its governing rules.
modes:
  - slug: touched
    title: Review touched canon
    entry: Should the review start from canon changed on a branch or since a named commit?
    steps:
      - canon-gather
      - canon-contradictions
      - canon-claims
      - canon-findings
      - close
  - slug: full
    title: Review all canon in scope
    entry: Should the review cover canon in scope whether or not it changed?
    steps:
      - canon-gather
      - canon-contradictions
      - canon-claims
      - canon-findings
      - close
---
Check canon for conflicting rules and false claims. File only verified findings as notes and change no canon.
