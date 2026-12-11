"""The one way a hook reads the override record.

A hook that is about to refuse calls `override_passes`; it asks the override
entry (`bottega override check --consume`) and allows only when that exits 0.
A lookup that cannot run counts as no override. A hook keeps no bypass of its
own: no environment variable, flag or file is read here.
"""
from __future__ import annotations

import json
import os
import shlex
import subprocess

from hook_paths import bottega_bin, configured_bottega_bin

GRANT_BIN = "bottega"
REGISTRY_PATH = os.path.join(os.path.dirname(__file__), "..", "..", "shared", "hook-refusals.json")
LOOKUP_TIMEOUT_SECONDS = 10


def registry_entry(code: str, path: str = REGISTRY_PATH) -> dict | None:
    """The registry entry for a hook refusal code, or None when it cannot be read."""
    try:
        with open(path, encoding="utf-8") as handle:
            entries = json.load(handle)["entries"]
    except (OSError, ValueError, KeyError):
        return None
    return next((entry for entry in entries if entry.get("code") == code), None)


def entry_binary(env=None) -> str:
    """The binary that reads the record: the configured one, else the main checkout's."""
    environment = env if env is not None else os.environ
    configured = configured_bottega_bin(environment)
    if configured:
        return configured
    main_checkout = environment.get("BOTTEGA_MAIN_CHECKOUT")
    if main_checkout and os.path.isabs(main_checkout):
        return os.path.join(main_checkout, "bin", "bottega")
    return bottega_bin()


def grant_command(code: str, subject_id: str, path: str = REGISTRY_PATH) -> str:
    """The exact `override grant` command for this refusal and subject, from the registry template."""
    entry = registry_entry(code, path)
    quoted_id = shlex.quote(subject_id)
    if not entry or not entry.get("remedy"):
        return (
            f"{GRANT_BIN} --override {code} --reason <why the refusal does not apply> "
            f"override grant --code {code} --subject-kind <kind> --subject-id {quoted_id}"
        )
    return (
        entry["remedy"]
        .replace("{bin}", GRANT_BIN)
        .replace("{code}", code)
        .replace("{kind}", entry.get("subjectKind") or "")
        .replace("{id}", quoted_id)
    )


def entry_line(code: str, subject_id: str) -> str:
    """The line a denial adds so the refusal names the override entry."""
    return f"to pass it once through the override entry: {grant_command(code, subject_id)}"


def override_passes(code: str, subject_kind: str, subject_id: str, run=subprocess.run) -> bool:
    """True only when `override check --consume` exits 0; any failure to run it is no override."""
    if not subject_id:
        return False
    try:
        result = run(
            [
                entry_binary(), "override", "check",
                "--code", code,
                "--subject-kind", subject_kind,
                "--subject-id", subject_id,
                "--consume",
            ],
            capture_output=True,
            text=True,
            timeout=LOOKUP_TIMEOUT_SECONDS,
        )
    except (OSError, subprocess.SubprocessError, ValueError):
        return False
    return result.returncode == 0
