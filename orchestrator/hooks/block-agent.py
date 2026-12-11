#!/usr/bin/env python3
"""PreToolUse hook: prefer an external agent, which costs no Claude allotment
at all, over a Claude subagent, which costs the same pool as this session.

THE DENIAL HAS TO NAME A ROUTE THAT EXISTS. For most of this gate's life every
job it could point at was read-only, so a session with implementation work to
delegate was denied and handed a menu with nothing on it that fit — leaving
"do it inline" or "try the spawn again" as the only moves. That is not a
compliance problem, it is a rule forbidding the only available path, and the
fix was to build the path rather than to word the refusal more firmly.

The accounting is not "subagents save nothing" - a subagent keeps its reading
out of the parent context, and the parent re-reads its context on every
remaining turn. Inlining 100 KB of reading into a long session is worse than a
subagent that reads it and returns 3 KB. The ordering that follows is:

  1. external agent, when one can do the job          - zero allotment
  2. Claude subagent, when none can (needs the web)   - costs once, not per turn
  3. inline reading                                    - costs on every later turn

So this denies (1)-shaped work and allows (2).

WEB WORK DECLARES ITSELF. Earlier this guessed from phrasing, which failed in
both directions: it denied "Research design-system doc practice" (genuine web
work) and then allowed the same task on its third rewording. A caller that
needs the network says so, in the prompt or description:

    NEEDS-WEB

Only the first 200 characters of either field are checked. A declaration has
to be part of the caller's request, not a quoted repository excerpt deep in it.

That is a declaration, not a lock. Anyone can write it, and the point is not to
prevent them - it is that writing it is deliberate and recorded, so a habit of
declaring web work that is not web work shows up in the log rather than hiding
in a regex.

A URL is NOT a declaration. A prompt can quote a docs link or a stack trace
without anyone deciding it needs the network. A URL is recorded in the reason
and nothing more.

EVERY DECISION IS LOGGED to the orchestrator's `spawn` table - allowed, denied,
and the tool calls this does not gate at all. Subagents are ~18% of Claude spend
here and none of it was attributable before; a gate that cannot report what it
let through cannot be tuned. A write that fails says so on stderr and falls back
to a sidecar log rather than vanishing.

Allowed through:
  - delegation.implement or delegation.review = harness on this machine
  - NEEDS-WEB in the first 200 characters of the prompt or description
  - subagent_type in ALLOW                   Claude-specific knowledge
  - a recorded override of hook.delegation-blocked for this session, read through
    `bottega override check --consume` (see hook_override.py)

DENIAL ONLY HAPPENS ON PreToolUse. SubagentStart cannot carry a permission
decision and has no prompt to judge, so it is audit-only.
"""
import json, os, re, sqlite3, subprocess, sys, time, uuid

sys.path.insert(0, os.path.dirname(__file__))
from registered_scope import should_hook_act
from hook_emission import record_emission
from hook_paths import bottega_bin
from hook_override import entry_line, override_passes

ALLOW = {"claude-code-guide"}

ORCHESTRATOR_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DB = os.environ.get("BOTTEGA_ORCHESTRATOR_DB") or subprocess.check_output(
    [bottega_bin(), "machine", "store-path"], text=True,
)
DB = (DB.splitlines() or [""])[0].strip()
# Where a decision goes when sqlite will not take it. A gate that cannot say
# what it did is the thing this table exists to prevent, so a failed write has
# to leave a mark somewhere rather than evaporate.
FALLBACK_LOG = os.path.join(os.path.dirname(DB), "spawn-fallback.log") if DB else None
BOTTEGA_BIN = bottega_bin()

# A declaration, not a vocabulary match. The old fuzzy list ("online", "docs",
# "benchmark", "pricing") is gone: it is what made rewording work.
DECLARED = re.compile(r"\bNEEDS[-_ ]?WEB\b", re.I)
URL = re.compile(r"https?://")


DELEGATION_KEYS = ("delegation.implement", "delegation.review")


def harness_delegated_keys():
    """Admit any native spawn when either class is harness; any read failure preserves the gate."""
    try:
        result = subprocess.run(
            [BOTTEGA_BIN, "machine", "config", "list", "--machine", "--json"],
            check=True,
            capture_output=True,
            text=True,
            timeout=5,
        )
        rows = json.loads(result.stdout)
        enabled = [
            row["key"]
            for row in rows
            if row.get("key") in DELEGATION_KEYS
            and row.get("value") == "harness"
        ]
        return enabled
    except Exception:
        return []


def mint_uuid7():
    """Mint an RFC 9562 UUIDv7 on both new and old Python runtimes."""
    standard = getattr(uuid, "uuid7", None)
    if callable(standard):
        return standard()
    timestamp = int(time.time() * 1000) & ((1 << 48) - 1)
    random_bits = int.from_bytes(os.urandom(10), "big") & ((1 << 74) - 1)
    random_a = random_bits >> 62
    random_b = random_bits & ((1 << 62) - 1)
    value = (
        (timestamp << 80)
        | (0b0111 << 76)
        | (random_a << 64)
        | (0b10 << 62)
        | random_b
    )
    return uuid.UUID(int=value)


def session_id(payload):
    """Which session this is.

    The payload's own session_id first: it is what the event is actually about,
    and reading the environment instead attributed a spawn to whichever session
    happened to own this process.

    Then CLAUDE_CODE_SESSION_ID, which is always set and unique per session.
    CLAUDE_CODE_BRIDGE_SESSION_ID is last: it only exists while Remote Control is
    connected and is SHARED between sessions on the bridge, so preferring it
    filed runs under whichever session happened to share the connection.
    """
    return (
        (payload or {}).get("session_id")
        or os.environ.get("CLAUDE_CODE_SESSION_ID")
        or os.environ.get("CLAUDE_CODE_BRIDGE_SESSION_ID")
    )


def log(decision, why, inp, event, payload=None):
    """Record the decision. Never let logging break a session — but never let it
    disappear silently either.

    A write that fails says so on stderr (Claude shows it as a non-blocking hook
    error) and lands in a sidecar log, so a locked database cannot leave the
    gate denying while its record silently stays empty.

    The 5s connect timeout is raised to match orchestrator's own busy_timeout: a spawn
    that arrives during a fan-out was being given a third of the patience the
    writers it is competing with have.
    """
    row = (
        None,
        time.strftime("%Y-%m-%dT%H:%M:%S"),
        session_id(payload),
        os.getcwd(),
        event,
        # PreToolUse calls it subagent_type; SubagentStart calls it agent_type.
        inp.get("subagent_type") or inp.get("agent_type"),
        (inp.get("description") or "")[:300],
        len(inp.get("prompt") or ""),
        decision,
        why,
    )
    if not DB:
        print(
            "bottega: spawn decision not persisted (orchestrator store path unresolved): "
            + "\t".join("" if value is None else str(value) for value in row),
            file=sys.stderr,
        )
        return
    try:
        # Python is the hook's language-local minter; a Bun process per event would make the gate expensive.
        # Mint inside the same fail-open boundary as the write so a minter failure is recorded like any
        # other failed spawn write, without inventing a substitute identity.
        row = (str(mint_uuid7()), *row[1:])
        # No CREATE TABLE here: orchestrator owns the schema and creates it on open.
        # Taking a schema lock on every spawn only contended with the writers
        # this then had to wait for.
        db = sqlite3.connect(f"file:{DB}?mode=rw", uri=True, timeout=15)
        db.execute("PRAGMA busy_timeout = 15000")
        db.execute(
            "INSERT INTO spawn (record_id, at, session_id, cwd, event, subagent_type,"
            " description, prompt_bytes, decision, why) VALUES (?,?,?,?,?,?,?,?,?,?)",
            row,
        )
        db.commit()
        db.close()
    except Exception as e:
        print(f"bottega: spawn not logged ({e.__class__.__name__}: {e})", file=sys.stderr)
        try:
            with open(FALLBACK_LOG, "a") as fh:
                fh.write("\t".join("" if v is None else str(v) for v in row) + "\n")
        except Exception:
            pass  # out of places to put it; the stderr line is the last word


def main() -> int:
    try:
        payload = json.load(sys.stdin)
    except Exception as e:
        print(f"bottega: hook payload could not be parsed ({e.__class__.__name__}: {e})", file=sys.stderr)
        try:
            row = (time.strftime("%Y-%m-%dT%H:%M:%S"), "payload could not be parsed")
            if FALLBACK_LOG is None:
                raise OSError("orchestrator store path unresolved")
            with open(FALLBACK_LOG, "a") as fh:
                fh.write("\t".join(row) + "\n")
        except Exception:
            pass  # stderr is the last fail-open record available
        return 0  # never block on a malformed payload
    if not should_hook_act(payload):
        return 0

    # Two payload shapes reach here, and only ONE of them can deny.
    #
    # PreToolUse carries tool_name plus a tool_input object holding the
    # description and prompt, and it is the event that accepts a
    # permissionDecision. SubagentStart is a context event: it carries only
    # agent_id/agent_type, it has no prompt to read, and a permissionDecision in
    # its reply fails schema validation and blocks nothing. Emitting one there
    # produced a phantom `denied` row and a hook error beside a spawn that
    # started anyway. So SubagentStart is audit-only now.
    event = payload.get("hook_event_name")
    if event == "SubagentStart":
        log("seen", "subagent-start-audit", payload, event, payload)
        return 0
    if payload.get("tool_name") not in ("Agent", "Task"):
        # Recorded rather than dropped. Anything else that spawns agents —
        # Workflow above all, which fans out dozens — used to leave no trace at
        # all, so the expensive path was the invisible one.
        log("ignored", f"unmatched tool {payload.get('tool_name')!r}", payload.get("tool_input") or {}, event, payload)
        return 0
    inp = payload.get("tool_input") or {}

    harness_settings = harness_delegated_keys()
    if harness_settings:
        log("harness-delegation", ",".join(harness_settings), inp, event, payload)
        return 0

    declaration_fields = (
        str(inp.get("description") or "")[:200],
        str(inp.get("prompt") or "")[:200],
    )
    blob = "\n".join(str(inp.get(k) or "") for k in ("description", "prompt"))

    if inp.get("subagent_type") in ALLOW:
        log("allowed", "allowlist", inp, event, payload)
        return 0
    if any(DECLARED.search(field) for field in declaration_fields):
        log("allowed", "declared-web", inp, event, payload)
        return 0

    # The refusal path only: ask the override record whether this session passed it.
    session = session_id(payload) or ""
    if override_passes("hook.delegation-blocked", "session", session):
        log("allowed", "override-entry", inp, event, payload)
        return 0

    # A URL is evidence, not a declaration.
    #
    # It used to allow the spawn on its own, which made it the rewording path
    # this gate had already removed once: any file-reading prompt that happened
    # to quote a docs link, a stack trace, or a repo URL walked straight
    # through, without anyone deciding it needed the web. NEEDS-WEB is the
    # declaration, and the point of it is that writing it is a deliberate,
    # recorded act. So a URL is now only noted in the reason.
    log("denied", "delegable-with-url" if URL.search(blob) else "delegable", inp, event, payload)
    desc = (inp.get("description") or "").strip() or "this work"
    output = {
        "hookSpecificOutput": {
            # Always PreToolUse: this is the only event that reaches here now,
            # and it is the only one whose schema accepts a permissionDecision.
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": (
                f"An external agent costs no Claude allotment; a subagent costs this "
                f"session's. {desc!r} looks like work an external agent can do.\n\n"
                "YOUR ROLE: you are the architect, orchestrator and judge. You design "
                "the change, you rule on decisions, you review what comes back. The "
                "agents build.\n\n"
                "  bottega run start <job> \"<prompt>\"        # bottega agent jobs - to see job types\n"
                "  bottega run start file-question --file /path/to/prompt.txt\n\n"
                "TO DELEGATE IMPLEMENTATION - this is not read-only work any more:\n"
                "  bottega run start implement \"<spec>\"      # writes, in a throwaway worktree\n"
                "  bottega run start fix \"<one change>\"      # a narrow, already-diagnosed change\n"
                "  bottega question inbox                       # design decisions a worker stopped to ask\n"
                "  bottega question answer <id> \"<ruling>\"     # rule, and resume it where it stopped\n"
                "  bottega run diff <id>                   # what it actually changed\n\n"
                "A worker escalates every design decision to you rather than guessing, "
                "so delegating implementation does not delegate the design.\n\n"
                "Then score it so routing improves:\n"
                "  bottega score <id> <none|partial|full> [wrong|mixed|right] [drifted|partial|faithful]\n\n"
                "IF THIS NEEDS THE WEB, no external agent can do it - they have no "
                "network. Re-issue the same call with NEEDS-WEB in the prompt and it "
                "will be allowed. Say it only when it is true: every spawn is logged, "
                "and declaring web work that is not web work is visible in the log.\n\n"
                + entry_line("hook.delegation-blocked", session or "<session id>")
            ),
        }
    }
    reason = output["hookSpecificOutput"]["permissionDecisionReason"]
    record_emission(payload, "denyReason", reason)
    print(json.dumps(output))
    return 0


if __name__ == "__main__":
    sys.exit(main())
