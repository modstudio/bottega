"""Shared hook paths and the heartbeat arm command."""
from __future__ import annotations

import os
import shlex


def heartbeat_path() -> str:
    return os.path.abspath(os.path.join(os.path.dirname(__file__), "orch-heartbeat.sh"))


def checkout_hooks() -> bool:
    return os.path.exists(os.path.join(os.path.dirname(__file__), "..", "..", ".git"))


def configured_bottega_bin(env=None) -> str | None:
    environment = env if env is not None else os.environ
    configured = environment.get("BOTTEGA_BIN")
    if configured and os.path.isabs(configured):
        return configured
    return None


def heartbeat_arm_command(
    session_id: str,
    checkout: bool | None = None,
    executable: str | None = None,
) -> str | None:
    is_checkout = checkout_hooks() if checkout is None else checkout
    arm = f"{shlex.quote(heartbeat_path())} {shlex.quote(session_id)}"
    if is_checkout:
        return arm
    if executable:
        return f"BOTTEGA_BIN={shlex.quote(executable)} {arm}"
    return None


def arm_context(
    session_id: str,
    checkout: bool | None = None,
    executable: str | None = None,
) -> str:
    # The distribution cases mirror shared/heartbeat-guidance.ts; Python also
    # renders the no-BOTTEGA_BIN install state, which that producer never needs.
    is_checkout = checkout_hooks() if checkout is None else checkout
    arm = heartbeat_arm_command(
        session_id,
        checkout=is_checkout,
        executable=executable,
    )
    if is_checkout:
        return f"Arm under Monitor from the main checkout: {arm}"
    if arm is not None:
        return f"Arm under Monitor: {arm}"
    return (
        "Heartbeat needs BOTTEGA_BIN on this install; "
        "run bottega machine settings apply, then start a new session "
        "to get the arm command"
    )


def bottega_bin():
    configured = configured_bottega_bin()
    if configured:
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
