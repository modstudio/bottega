"""Paths shared by harness hooks."""
from __future__ import annotations

import os
import shlex


def heartbeat_path() -> str:
    return os.path.abspath(os.path.join(os.path.dirname(__file__), "orch-heartbeat.sh"))


def checkout_hooks() -> bool:
    return os.path.exists(os.path.join(os.path.dirname(__file__), "..", "..", ".git"))


def arm_context(session_id: str, checkout: bool | None = None) -> str:
    # Distribution text mirrors shared/heartbeat-guidance.ts.
    is_checkout = checkout_hooks() if checkout is None else checkout
    arm = f"{heartbeat_path()} {session_id}"
    if is_checkout:
        return f"Arm under Monitor from the main checkout: {arm}"
    executable = os.environ.get("BOTTEGA_BIN")
    if executable:
        return f"Arm under Monitor: BOTTEGA_BIN={shlex.quote(executable)} {arm}"
    return (
        f"Arm under Monitor from the main checkout: {arm}\n"
        "Heartbeat needs BOTTEGA_BIN on this install; "
        "run bottega machine settings apply"
    )


def bottega_bin():
    configured = os.environ.get("BOTTEGA_BIN")
    if configured and os.path.isabs(configured):
        return configured
    root = os.path.abspath(os.path.join(os.path.dirname(__file__), "../.."))
    return os.path.join(root, "bin", "bottega")


def state_root(env=None):
    environment = env if env is not None else os.environ
    override = environment.get("BOTTEGA_STATE_HOME")
    state_slug = "BOTTEGA_STATE_HOME".removesuffix("_STATE_HOME").lower()
    if override:
        if not os.path.isabs(override):
            raise RuntimeError(
                "BOTTEGA_STATE_HOME must be an absolute state root; "
                "set it to an absolute path"
            )
        return override
    xdg = environment.get("XDG_STATE_HOME")
    if xdg and os.path.isabs(xdg):
        return os.path.join(xdg, state_slug)
    home = environment.get("HOME")
    if not home:
        raise RuntimeError("cannot resolve platform state directory")
    return os.path.join(home, ".local", "state", state_slug)
