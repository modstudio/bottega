#!/usr/bin/env python3
"""SessionStart hook: resume briefs and monitor findings addressed here."""
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(__file__))
from inbox_question_decision import decide_inbox_questions
from notice_transport import (
    acknowledgement_refusals,
    monitor_lines,
    refused_notice_name,
    transportable_notice_id,
)
from board_hook_common import BOARD_CONTEXT_LINE
from registered_scope import orch_worker_session
from registered_scope import should_hook_act
from hook_emission import launch_detached, record_emission, text_stats
from hook_paths import (
    arm_context,
    bottega_bin,
    configured_bottega_bin,
    heartbeat_path,
    state_root as _state_root,
)

with open(
    os.path.join(os.path.dirname(__file__), "session-start-context.json"),
    encoding="utf-8",
) as context_limits_file:
    SESSION_START_CONTEXT_MAX_CHARS = json.load(context_limits_file)[
        "SESSION_START_CONTEXT_MAX_CHARS"
    ]

CONTEXT_SHOW_COMMAND = "bottega agent context show{session_option}"
FULL_CONTEXT_POINTER = "Full context: " + CONTEXT_SHOW_COMMAND.format(
    session_option=" --session {session}"
)
COMPACT_FIRST_ACT = (
    "First act: store each line of the summary's 'Unstored facts and pointers' section "
    "with `bottega agent context set --task <KEY> --id <slug> --kind fact --source \"compaction {session}\" '<line>'` "
    "on the narrowest task, before any other work. Use `--kind pointer` only when the line "
    "is a single reference; anything else is refused with the accepted forms. A line "
    "containing a single quote must be escaped for the shell."
)
MISSING_SESSION_BRIEFS_FILE = "session-brief-missing.json"


def _missing_session_brief_notices(env=None):
    try:
        path = os.path.join(
            _state_root(env), "orchestrator", MISSING_SESSION_BRIEFS_FILE
        )
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(descriptor, "r", encoding="utf-8") as source:
            value = json.load(source)
        if not isinstance(value, list) or any(
            not isinstance(item, dict)
            or not isinstance(item.get("session"), str)
            or not item["session"]
            or not isinstance(item.get("reason"), str)
            or not item["reason"]
            for item in value
        ):
            return []
        return [
            f"Session {item['session']} left no resume brief before sleep: "
            f"{item['reason']}\nRemedy: bottega session brief {item['session']}."
            for item in value
        ]
    except Exception:
        return []


def _acknowledge_missing_session_brief_notices(env=None):
    try:
        path = os.path.join(
            _state_root(env), "orchestrator", MISSING_SESSION_BRIEFS_FILE
        )
        os.unlink(path)
    except Exception:
        pass


def _start(bottega, *args, env=None, cwd=None):
    return subprocess.Popen(
        [bottega, *args],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
        cwd=cwd,
    )


def _uuid_string(value):
    if not isinstance(value, str):
        return False
    try:
        return str(uuid.UUID(value)) == value.lower()
    except ValueError:
        return False


def _valid_filed_issue_loop_run(item):
    return (
        isinstance(item, dict)
        and _uuid_string(item.get("runId"))
        and isinstance(item.get("job"), str)
        and isinstance(item.get("issueKey"), str)
    )


def _valid_blocked_issue_tree(item):
    return (
        isinstance(item, dict)
        and _uuid_string(item.get("runId"))
        and isinstance(item.get("path"), str)
        and isinstance(item.get("why"), str)
    )


def _start_settings_apply(bottega, env=None):
    log_path = os.path.join(_state_root(env), "orchestrator", "settings-apply.log")
    os.makedirs(os.path.dirname(log_path), mode=0o700, exist_ok=True)
    descriptor = os.open(
        log_path,
        os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW,
        0o600,
    )
    log = os.fdopen(descriptor, "a", encoding="utf-8")
    offset = os.lseek(descriptor, 0, os.SEEK_END)
    try:
        proc = subprocess.Popen(
            [bottega, "machine", "settings", "apply"],
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
            text=True,
            env=env,
            start_new_session=True,
        )
    finally:
        log.close()
    return proc, log_path, offset


def _wait_settings_apply(proc, deadline, log_path, offset):
    try:
        timeout = None if proc.poll() is not None else max(0, deadline - time.monotonic())
        proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        return None
    descriptor = os.open(log_path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(descriptor, "r", encoding="utf-8", errors="replace") as log:
        log.seek(offset)
        output = log.read()
    return subprocess.CompletedProcess(proc.args, proc.returncode, output, "")


def _settings_apply_start_failure(error):
    return f"Settings apply was not started: {error}."


def _settings_apply_read_failure(log_path, error):
    return f"Settings apply result at {log_path} could not be read: {error}."


def _kill(proc):
    if proc is None or proc.poll() is not None:
        return
    proc.kill()
    try:
        proc.communicate()
    except Exception:
        pass


def _wait(proc, deadline):
    try:
        timeout = None if proc.poll() is not None else max(0, deadline - time.monotonic())
        stdout, _ = proc.communicate(timeout=timeout)
        return subprocess.CompletedProcess(proc.args, proc.returncode, stdout or "", _ or "")
    except Exception:
        _kill(proc)
        return subprocess.CompletedProcess(proc.args, -1, "", None)


def _resume_sentence(source, open_briefs):
    continuation = source in ("clear", "compact", "fork")
    if len(open_briefs) == 1:
        slug = open_briefs[0]["slug"]
        if continuation:
            return (
                f"Open resume brief `{slug}`. Offer to resume from it; "
                "fetch with get_doc only after they agree, then run bottega doc consume."
            )
        return (
            f"Open resume brief `{slug}`. Ask whether to load it before fetching with get_doc; "
            "after they agree and it is loaded, run bottega doc consume."
        )
    if continuation:
        return (
            "Open resume briefs above. Offer to resume from one of them; "
            "fetch with get_doc only after they agree, then run bottega doc consume."
        )
    return (
        "Open resume briefs above. Ask which (if any) to load before fetching with get_doc; "
        "after they agree and one is loaded, run bottega doc consume."
    )


def _context_brief_fallback(session):
    return (
        "Context brief unavailable; run "
        f"bottega agent context brief --session {session or '<id>'}."
    )


def _context_brief_slice(completed, session):
    fallback = _context_brief_fallback(session)
    if completed is None or completed.returncode != 0:
        return fallback
    text = (completed.stdout or "").strip()
    return text or fallback


def _context_protocol():
    return (
        "Context writes: a ruling or position after a question is answered or a workflow step is ruled; a fact or pointer when learned.\n"
        "Place each item once on the narrowest task or epic it binds; session context is only for "
        "work that binds no single task or epic. Full protocol: bottega agent context --help."
    )


# An over-cap brief is previewed only at its head, so a line that must be acted on goes first, while the full-context pointer stays last.
def _with_full_context_pointer(text, session):
    if len(text) <= SESSION_START_CONTEXT_MAX_CHARS:
        return text
    return _join_sections(text, FULL_CONTEXT_POINTER.format(session=session))


def _with_compact_first_act(text, source, session):
    if source != "compact":
        return text
    first_act = COMPACT_FIRST_ACT.format(session=session)
    joined = _join_sections(text, first_act)
    if len(joined) > SESSION_START_CONTEXT_MAX_CHARS:
        return _join_sections(first_act, text)
    return joined


def _context_size(text):
    return text_stats(text)


def _record_injection(bottega, cwd, env, session, source, text):
    size_bytes, lines, chars = _context_size(text)
    try:
        launch_detached(
            bottega,
            [
                "agent",
                "context",
                "record-injection",
                "--session",
                session,
                "--source",
                source,
                "--bytes",
                str(size_bytes),
                "--lines",
                str(lines),
                "--chars",
                str(chars),
            ],
            env,
            cwd,
        )
    except Exception as error:
        print(f"session-brief: injection recording failed: {error}", file=sys.stderr)


HOOK_CONTEXT_MAX_CHARS = 9000
HOOK_CONTEXT_TRUNCATION_MARKER = "…"

# Least important first. Board notices are separately droppable at lowest priority.
_HOOK_CONTEXT_DROPPABLE = (
    ("board", "board notices", "bottega board read --all"),
    ("issues", "filed issues", "bottega workflow fix-defect --waiting"),
    ("inbox", "inbox detail", "bottega question inbox"),
    ("extra", "heartbeat and monitor extra", "bottega machine monitor"),
    ("resume_table", "resume table", "bottega doc resumes"),
)
_HOOK_CONTEXT_REST = ("resume_table", "inbox", "issues", "extra", "board")


def _join_sections(*sections):
    return "\n".join(section for section in sections if section)


def _drop_note(dropped):
    if not dropped:
        return ""
    parts = [f"{name} ({command})" for name, command in dropped]
    if len(parts) == 1:
        return f"Dropped {parts[0]}."
    return f"Dropped {', '.join(parts[:-1])} and {parts[-1]}."


def _fit_to_budget(text, budget):
    if len(text) <= budget:
        return text
    marker = HOOK_CONTEXT_TRUNCATION_MARKER
    if budget < len(marker):
        return ""
    return text[: budget - len(marker)] + marker


def _board_id(row):
    value = row.get("id") if isinstance(row, dict) else None
    if isinstance(value, int) and not isinstance(value, bool) and value > 0:
        return str(value)
    if isinstance(value, str) and value.isascii() and value.isdigit() and value[0] != "0":
        return value
    if isinstance(value, str) and str(uuid.UUID(value)) == value.lower():
        return value
    raise ValueError("invalid board notice id")


def _board_payload(completed):
    try:
        result = json.loads(completed.stdout)
        if isinstance(result, list):
            rows = result
            warning = None
            withheld = 0
        elif isinstance(result, dict):
            rows = result.get("notices")
            warning = result.get("warning")
            withheld = result.get("withheldOlderCount", 0)
            if warning is not None and not isinstance(warning, str):
                raise ValueError("invalid board warning")
        else:
            raise ValueError("invalid board notice response")
        if not isinstance(rows, list) or not all(
            isinstance(row, dict)
            and isinstance(row.get("text"), str)
            and isinstance(row.get("oneLine"), str)
            for row in rows
        ):
            raise ValueError("invalid board notice response")
        if not isinstance(withheld, int) or isinstance(withheld, bool) or withheld < 0:
            raise ValueError("invalid withheld board count")
        for row in rows:
            _board_id(row)
        return rows, warning, withheld
    except Exception:
        raise ValueError("invalid board notice response")


def _board_start_slice(completed):
    if completed is None:
        return "", [], "", 0, 0
    if completed.returncode != 0:
        failure = "Board could not be read; bottega board read shows it."
        return failure, [], failure, 0, 0
    try:
        rows, warning, withheld = _board_payload(completed)
    except ValueError:
        failure = "Board could not be read; bottega board read shows it."
        return failure, [], failure, 0, 0
    prefix = [BOARD_CONTEXT_LINE] if rows else []
    full = "\n\n".join([*prefix, *(row["text"] for row in rows), *([warning] if warning else [])])
    compact = [row["oneLine"] for row in rows]
    compact_text = "\n".join([*prefix, *compact, *([warning] if warning else [])])
    return full, [_board_id(row) for row in rows], compact_text, len(rows), withheld


def _withheld_board_notice(count):
    if not count:
        return None
    noun = "message" if count == 1 else "messages"
    return (
        f"{count} unexpired board {noun} posted before this session were withheld; "
        "bottega board read shows them."
    )


def _inbox_notices(inbox_decision):
    notices = []
    if inbox_decision.worker:
        noun = "question" if inbox_decision.worker == 1 else "questions"
        notices.append(
            f"{inbox_decision.worker} worker {noun} for this session "
            "(bottega question inbox)."
        )
    if inbox_decision.user:
        notices.append(
            f"{inbox_decision.user} waiting on you (bottega question inbox)."
        )
    return notices


def _emitted_board_ids(output, board_text, board_ids):
    emitted_context = (
        output.get("hookSpecificOutput", {}).get("additionalContext", "")
        if isinstance(output, dict) else ""
    )
    return list(board_ids) if board_ids and board_text and board_text in emitted_context else []


def _monitor_delivery(stdout, owner_session):
    result = json.loads(stdout)
    if isinstance(result, list):
        rows = result
        warning = None
    elif isinstance(result, dict):
        rows = result.get("notices")
        warning = result.get("warning")
    else:
        raise ValueError("invalid monitor notice JSON")
    if not isinstance(rows, list) or (warning is not None and not isinstance(warning, str)):
        raise ValueError("invalid monitor notice JSON")
    if not all(
        isinstance(item, dict)
        and isinstance(item.get("kind"), str)
        and isinstance(item.get("subject"), str)
        and isinstance(item.get("label"), str)
        and isinstance(item.get("detail"), str)
        and isinstance(item.get("noticeId"), str)
        and item.get("ownerSession") == owner_session
        for item in rows
    ):
        raise ValueError("invalid monitor notice JSON")
    # A notice this hook cannot carry into the acknowledgement list is named and
    # skipped; the rest of the batch is still delivered and acknowledged.
    delivered = []
    refused = []
    for index, item in enumerate(rows):
        if transportable_notice_id(item["noticeId"]):
            delivered.append(item)
        else:
            refused.append(refused_notice_name(item, index))
    return delivered, warning, refused


def _monitor_notice_command(bottega, skip_board_refresh=False):
    command = [bottega, "machine", "monitor", "--notices", "--json"]
    if skip_board_refresh:
        command.append("--skip-board-refresh")
    return command


def _monitor_ack_command(bottega, monitor_notices):
    """The acknowledgement call; --json selects the declared result acknowledgement_refusals reads."""
    return [
        bottega, "machine", "monitor", "--ack-notices",
        ",".join(str(item["noticeId"]) for item in monitor_notices), "--json",
    ]


def assemble_additional_context(
    writing_guide="",
    autonomy="",
    resume_offer="",
    resume_table="",
    inbox="",
    issues="",
    extra="",
    board="",
    budget=HOOK_CONTEXT_MAX_CHARS,
):
    sections = {
        "writing_guide": writing_guide.strip(),
        "autonomy": autonomy.strip(),
        "resume_offer": resume_offer.strip(),
        "resume_table": resume_table.strip(),
        "inbox": inbox.strip(),
        "issues": issues.strip(),
        "extra": extra.strip(),
        "board": board.strip(),
    }
    included = {key: sections[key] for key, _, _ in _HOOK_CONTEXT_DROPPABLE}
    dropped = []

    def compose():
        rest = [included[key] for key in _HOOK_CONTEXT_REST]
        # The guide is never dropped and leads, so the last-resort cut does not reach into it.
        body = _join_sections(
            sections["writing_guide"], sections["autonomy"], sections["resume_offer"], *rest
        )
        return _join_sections(body, _drop_note(dropped))

    text = compose()
    if len(text) <= budget:
        return text
    for key, name, command in _HOOK_CONTEXT_DROPPABLE:
        if not included[key]:
            continue
        included[key] = ""
        dropped.append((name, command))
        text = compose()
        if len(text) <= budget:
            return text
    return _fit_to_budget(text, budget)


def assemble_session_start_context(
    sections, board_full, board_titles, board_count, budget=HOOK_CONTEXT_MAX_CHARS
):
    full_context = assemble_additional_context(**{**sections, "board": board_full}, budget=budget)
    if not board_full or board_full in full_context or board_count == 0:
        return full_context, "full", None
    title_context = assemble_additional_context(**{**sections, "board": board_titles}, budget=budget)
    if board_titles and board_titles in title_context:
        return title_context, "titles", None
    context = assemble_additional_context(**{**sections, "board": ""}, budget=budget)
    noun = "message" if board_count == 1 else "messages"
    verb = "is" if board_count == 1 else "are"
    notice = f"{board_count} board {noun} {verb} waiting; bottega board read shows them."
    return context, "count", notice


def _autonomy_slice(completed):
    if completed.returncode == -1:
        return "", "Autonomy observation timed out; autonomy state is unknown."
    if completed.returncode != 0:
        return (
            "",
            f"Autonomy command failed with exit {completed.returncode}; autonomy state is unknown.",
        )
    try:
        result = json.loads(completed.stdout)
        if not isinstance(result, dict) or not isinstance(result.get("registered"), bool):
            raise ValueError("invalid context JSON")
        if not result["registered"]:
            return "", None
        text = result.get("text")
        if not isinstance(text, str):
            raise ValueError("invalid context JSON")
        return text, None
    except Exception:
        return "", "Autonomy response was invalid; autonomy state is unknown."


def _writing_guide_slice(completed):
    """The task, commit and pull request writing guides of a registered project; empty when none was reported."""
    if completed.returncode != 0:
        return ""
    try:
        result = json.loads(completed.stdout)
        guide = result.get("writingGuide") if result.get("registered") is True else None
    except Exception:
        return ""
    return guide if isinstance(guide, str) else ""


def _inbox_counts(stdout):
    inbox_result = json.loads(stdout)
    if (
        not isinstance(inbox_result, dict)
        or not isinstance(inbox_result.get("cwd_registered"), bool)
        or (
            inbox_result.get("project") is not None
            and not isinstance(inbox_result.get("project"), str)
        )
    ):
        raise ValueError("invalid scoped inbox JSON")
    questions = inbox_result.get("rows")
    return decide_inbox_questions(questions)


def _settings_apply_notice(completed):
    if completed is None:
        return None
    lines = [
        line.strip()
        for text in (completed.stdout or "", completed.stderr or "")
        for line in text.splitlines()
        if line.strip()
    ]
    if completed.returncode != 0:
        refused = [line for line in lines if "refused" in line]
        detail = "; ".join(refused or lines[:1])
        suffix = f": {detail}" if detail else ""
        return f"Settings apply failed with exit {completed.returncode}{suffix}."
    if any(": applied;" in line for line in lines):
        return "settings applied; they take effect in the next session"
    return None


def main() -> int:
    try:
        payload = json.load(sys.stdin)
    except Exception:
        return 0
    if not should_hook_act(payload):
        return 0
    if orch_worker_session():
        return 0
    missing_session_brief_notices = _missing_session_brief_notices()
    os.environ["BOTTEGA_CALLER"] = "hook:session-brief"
    session_started_at = datetime.now(timezone.utc).isoformat(
        timespec="milliseconds"
    ).replace("+00:00", "Z")
    resumes_p = inbox_p = waiting_p = monitor_p = context_p = settings_p = board_p = brief_p = None
    settings_log_path = settings_log_offset = None
    settings_start_failure = None
    settings_read_failure = None
    capability_dir = None
    output = None
    board_text = ""
    board_ids = []
    board_titles = ""
    board_count = 0
    withheld_board_count = 0
    board_mode = "full"
    cwd = None
    sid = None
    bottega = None
    monitor_notices = []
    monitor_warning = None
    inbox_env = None
    notice_timeout = 1.0
    acknowledgement_timeout = 1.0
    notice_deadline = None
    stage = "initialize"
    failure_without_assembled_brief = False
    try:
        cwd = payload.get("cwd")
        if not cwd:
            return 0
        sid = payload.get("session_id") or os.environ.get("CLAUDE_CODE_SESSION_ID")
        brief_source = payload.get("source") in ("compact", "resume")
        bottega = bottega_bin()
        if not os.access(bottega, os.X_OK):
            message = f"Inbox command is missing or not executable: {bottega}; question state is unknown."
            output = {
                "hookSpecificOutput": {
                    "hookEventName": "SessionStart",
                    "additionalContext": "\n\n".join(missing_session_brief_notices),
                },
                "systemMessage": message,
            }
            return 0
        stage = "start command batch"
        resumes_p = _start(bottega, "doc", "resumes", "--cwd", cwd, "--json")
        inbox_env = os.environ.copy()
        if sid:
            inbox_env["CLAUDE_CODE_SESSION_ID"] = sid
            try:
                subprocess.run(
                    [bottega, "board", "presence", "--started-at", session_started_at],
                    env=inbox_env, stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL, timeout=1, check=False, cwd=cwd
                )
            except Exception:
                pass
            board_p = _start(bottega, "board", "read", "--claim", env=inbox_env, cwd=cwd)
        inbox_p = _start(
            bottega, "question", "inbox", "--all", "--active", "--cwd", cwd, "--json", env=inbox_env
        )
        waiting_p = _start(bottega, "workflow", "fix-defect", "--waiting", "--cwd", cwd, "--json")
        context_p = _start(bottega, "agent", "context", "--cwd", cwd, "--json")
        if brief_source and sid:
            brief_p = _start(
                bottega, "agent", "context", "brief", "--session", sid, cwd=cwd
            )
        try:
            settings_p, settings_log_path, settings_log_offset = _start_settings_apply(bottega)
        except Exception as error:
            settings_start_failure = _settings_apply_start_failure(error)
        monitor_failure = None
        if sid:
            try:
                capability_dir = tempfile.mkdtemp(prefix="orch-monitor-hook-")
                capability_path = os.path.join(capability_dir, "capability.json")
                capability_token = secrets.token_hex(32)
                with open(capability_path, "x", encoding="utf-8") as capability_file:
                    os.chmod(capability_path, 0o600)
                    json.dump({"token": capability_token, "pid": os.getpid()}, capability_file)
                inbox_env["BOTTEGA_MONITOR_CAPABILITY_PATH"] = capability_path
                inbox_env["BOTTEGA_MONITOR_CAPABILITY_TOKEN"] = capability_token
                monitor_p = _start(
                    *_monitor_notice_command(bottega, skip_board_refresh=True), env=inbox_env
                )
                notice_deadline = time.monotonic() + notice_timeout
            except Exception:
                monitor_failure = "Monitor notice delivery failed; addressed condition state is unknown."
        stage = "collect command results"
        deadline = time.monotonic() + 10
        resumes = _wait(resumes_p, deadline)
        inbox = _wait(inbox_p, deadline)
        waiting = _wait(waiting_p, deadline)
        autonomy = _wait(context_p, deadline)
        board = _wait(board_p, deadline) if board_p is not None else None
        brief = _wait(brief_p, deadline) if brief_p is not None else None
        board_text, board_ids, board_titles, board_count, withheld_board_count = (
            _board_start_slice(board)
        )
        settings_apply = None
        if settings_p is not None:
            try:
                settings_apply = _wait_settings_apply(
                    settings_p, deadline, settings_log_path, settings_log_offset
                )
            except Exception as error:
                settings_read_failure = _settings_apply_read_failure(
                    settings_log_path, error
                )

        stage = "parse command results"
        resume_table = ""
        resume_offer = ""
        extra_section = ""
        open_briefs = []
        lines = []
        unreadable = []
        resume_failure = None
        if resumes.returncode == 0:
            try:
                result = json.loads(resumes.stdout)
                if not isinstance(result, dict):
                    raise ValueError("invalid resume list JSON")
                raw_open = result.get("open")
                raw_unreadable = result.get("unreadable")
                if not isinstance(raw_open, list):
                    resume_failure = "Resume response was invalid; brief state is unknown."
                    raw_open = []
                for item in raw_open:
                    slug = item.get("slug") if isinstance(item, dict) else None
                    if (
                        isinstance(item, dict)
                        and isinstance(slug, str)
                        # Source of truth: docs.ts validateHistoricAddress. Slugs are 1-64
                        # lowercase letters, digits, or hyphens, starting alphanumeric.
                        and re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", slug)
                        and isinstance(item.get("title"), str)
                        and isinstance(item.get("age"), str)
                    ):
                        open_briefs.append(item)
                    else:
                        resume_failure = "Resume response was invalid; brief state is unknown."
                if not isinstance(raw_unreadable, list):
                    resume_failure = "Resume response was invalid; brief state is unknown."
                    raw_unreadable = []
                for item in raw_unreadable:
                    if (
                        isinstance(item, dict)
                        and isinstance(item.get("slug"), str)
                        and item.get("reason") in ("no-frontmatter", "no-readable-status", "unrecognized-status")
                    ):
                        unreadable.append(item)
                    else:
                        resume_failure = "Resume response was invalid; brief state is unknown."
                lines = [
                    f'{item["slug"]:<24} {item["title"]:<24} {item["age"]}'
                    for item in open_briefs
                ]
            except Exception:
                resume_failure = "Resume response was invalid; brief state is unknown."
            if lines:
                noun = "resume brief" if len(lines) == 1 else "resume briefs"
                resume_table = f"{len(lines)} open {noun} (bottega doc resumes)"
                resume_offer = _resume_sentence(payload.get("source"), open_briefs)
            if unreadable:
                unread = "\n".join(
                    f'UNREADABLE RESUME BRIEF `{item["slug"]}`: {item["reason"]}.'
                    for item in unreadable
                )
                resume_table = _join_sections(resume_table, unread)
        elif resumes.returncode == -1:
            resume_failure = "Resume observation timed out; brief state is unknown."
        else:
            first = next(
                (line.strip() for line in (resumes.stderr or "").splitlines() if line.strip()),
                None,
            )
            detail = f": {first}" if first else ""
            resume_failure = (
                f"Resume command failed with exit {resumes.returncode}{detail}; "
                "brief state is unknown."
            )

        inbox_decision = None
        inbox_failure = None
        if inbox.returncode == 0:
            try:
                inbox_decision = _inbox_counts(inbox.stdout)
            except Exception:
                inbox_failure = "Inbox response was invalid; question state is unknown."
        elif inbox.returncode == -1:
            inbox_failure = "Inbox observation timed out; question state is unknown."
        else:
            inbox_failure = (
                f"Inbox command failed with exit {inbox.returncode}; question state is unknown."
            )

        waiting_issues = []
        unworked_issues = []
        unscored_loop_runs = []
        blocked_issue_loop = None
        waiting_failure = None
        if waiting.returncode == 0:
            try:
                waiting_result = json.loads(waiting.stdout)
                if (
                    not isinstance(waiting_result, dict)
                    or not isinstance(waiting_result.get("cwd_registered"), bool)
                    or (
                        waiting_result.get("project") is not None
                        and not isinstance(waiting_result.get("project"), str)
                    )
                ):
                    raise ValueError("invalid scoped filed issue waiting JSON")
                issue_state = waiting_result.get("state")
                if not isinstance(issue_state, dict):
                    raise ValueError("invalid filed issue waiting JSON")
                waiting_issues = issue_state.get("waiting")
                unworked_issues = issue_state.get("unworked")
                unscored_loop_runs = issue_state.get("unscored")
                blocked_issue_loop = issue_state.get("blocked")
                for issues in (waiting_issues, unworked_issues):
                    if not isinstance(issues, list) or not all(
                        isinstance(item, dict)
                        and isinstance(item.get("key"), str)
                        and (item.get("title") is None or isinstance(item.get("title"), str))
                        for item in issues
                    ):
                        raise ValueError("invalid filed issue waiting JSON")
                if not isinstance(unscored_loop_runs, list) or not all(
                    _valid_filed_issue_loop_run(item)
                    for item in unscored_loop_runs
                ):
                    raise ValueError("invalid filed issue unscored JSON")
                if blocked_issue_loop is not None and (
                    not isinstance(blocked_issue_loop, dict)
                    or not isinstance(blocked_issue_loop.get("limit"), int)
                    or not isinstance(blocked_issue_loop.get("held"), list)
                    or not all(
                        _valid_blocked_issue_tree(item)
                        for item in blocked_issue_loop["held"]
                    )
                ):
                    raise ValueError("invalid filed issue blocked JSON")
            except Exception:
                waiting_issues = []
                unworked_issues = []
                unscored_loop_runs = []
                blocked_issue_loop = None
                waiting_failure = "Filed issue waiting response was invalid; waiting state is unknown."
        elif waiting.returncode == -1:
            waiting_failure = "Filed issue waiting observation timed out; waiting state is unknown."
        else:
            waiting_failure = (
                f"Filed issue waiting command failed with exit {waiting.returncode}; "
                "waiting state is unknown."
            )

        autonomy_section, autonomy_failure = _autonomy_slice(autonomy)
        writing_guide = _writing_guide_slice(autonomy)
        notices = list(missing_session_brief_notices)
        inbox_lines = []
        issues_lines = []
        if inbox_failure:
            notices.append(inbox_failure)
        if resume_failure:
            notices.append(resume_failure)
        if waiting_failure:
            notices.append(waiting_failure)
        if autonomy_failure:
            notices.append(autonomy_failure)
        withheld_board_notice = _withheld_board_notice(withheld_board_count)
        if withheld_board_notice:
            notices.append(withheld_board_notice)
        settings_notice = (
            settings_start_failure
            or settings_read_failure
            or _settings_apply_notice(settings_apply)
        )
        if settings_notice:
            notices.append(settings_notice)
        for message in _inbox_notices(inbox_decision) if inbox_decision else []:
            notices.append(message)
            inbox_lines.append(message)
        if waiting_issues:
            keys = ", ".join(item["key"] for item in waiting_issues)
            message = f"{len(waiting_issues)} filed issue(s) waiting on a person: {keys}"
            notices.append(message)
            issues_lines.append(message)
        if unworked_issues:
            keys = ", ".join(item["key"] for item in unworked_issues)
            message = (
                f"{len(unworked_issues)} filed issue(s) not yet worked: {keys} - run bottega workflow fix-defect"
            )
            notices.append(message)
            issues_lines.append(message)
        if unscored_loop_runs:
            ids = ", ".join(str(item["runId"]) for item in unscored_loop_runs)
            message = (
                f"{len(unscored_loop_runs)} filed-issue loop run(s) await scoring: {ids} - read with bottega run result <id>, score with bottega score <id>"
            )
            notices.append(message)
            issues_lines.append(message)
        if blocked_issue_loop:
            held = blocked_issue_loop["held"]
            paths = ", ".join(item["path"] for item in held)
            message = (
                f"Filed-issue loop blocked: {len(held)} held issue trees ({paths}) - clear them before it takes more work"
            )
            notices.append(message)
            issues_lines.append(message)
        if open_briefs:
            slugs = ", ".join(f"`{item['slug']}`" for item in open_briefs)
            noun = "brief" if len(open_briefs) == 1 else "briefs"
            notices.append(f"Open resume {noun}: {slugs}.")
        if unreadable:
            slugs = ", ".join(f"`{item['slug']}`" for item in unreadable)
            noun = "brief" if len(unreadable) == 1 else "briefs"
            notices.append(f"Unreadable resume {noun}: {slugs}.")

        # Verify the heartbeat and hand over a ready-to-run Monitor command.
        # Do not launch it here: a hook cannot call Monitor, and backgrounding
        # it would send output nowhere while the session looked covered.
        # Compact/clear/fork already had their chance; re-handing is wallpaper.
        if payload.get("source") in ("startup", "resume"):
            heartbeat = heartbeat_path()
            if not os.access(heartbeat, os.X_OK):
                msg = f"Heartbeat missing or not executable: {heartbeat}"
                extra_section = _join_sections(extra_section, msg)
                notices.append(msg)
            else:
                # The payload's own session_id first, then the env var Claude always sets.
                if sid:
                    extra_section = _join_sections(
                        extra_section,
                        arm_context(sid, executable=configured_bottega_bin()),
                    )

        # Health is complete and retained before notice work begins. Notice delivery is
        # supplemental: no failure in minting, fetching, parsing, or acknowledging may
        # cost the SessionStart object that carries brief and question state.
        stage = "assemble health context"
        health_sections = {
            "writing_guide": writing_guide,
            "autonomy": autonomy_section,
            "resume_offer": resume_offer,
            "resume_table": resume_table,
            "inbox": "\n".join(inbox_lines),
            "issues": "\n".join(issues_lines),
            "extra": extra_section,
        }
        health_context, board_mode, board_count_notice = assemble_session_start_context(
            health_sections, board_text, board_titles, board_count
        )
        base_health_notices = list(notices)
        health_notices = list(base_health_notices)
        if board_count_notice:
            health_notices.append(board_count_notice)
        if brief_source:
            health_context = _join_sections(writing_guide, _context_brief_slice(brief, sid))
            health_notices = list(missing_session_brief_notices)
            board_mode = "count"
        else:
            health_context = _join_sections(_context_protocol(), health_context)
        if health_context or health_notices:
            output = {
                "hookSpecificOutput": {
                    "hookEventName": "SessionStart",
                    "additionalContext": health_context,
                }
            }
            if health_notices:
                output["systemMessage"] = " ".join(health_notices)
        stage = "deliver monitor notices"
        if monitor_p is not None:
            try:
                monitor = _wait(monitor_p, notice_deadline)
                if monitor.returncode == 0:
                    monitor_notices, monitor_warning, monitor_refused = _monitor_delivery(
                        monitor.stdout, sid
                    )
                    if monitor_refused:
                        noun = "notice" if len(monitor_refused) == 1 else "notices"
                        monitor_failure = (
                            f"Monitor refused {len(monitor_refused)} {noun} this session start: "
                            + "; ".join(monitor_refused)
                            + ". Inspect the notice producer."
                        )
                elif monitor.returncode == -1:
                    monitor_failure = "Monitor notice observation timed out; addressed condition state is unknown."
                else:
                    first = next(
                        (line.strip() for line in (monitor.stderr or "").splitlines() if line.strip()),
                        None,
                    )
                    detail = f": {first}" if first else ""
                    monitor_failure = (
                        f"Monitor notice command failed with exit {monitor.returncode}{detail}; "
                        "addressed condition state is unknown."
                    )
            except Exception:
                monitor_notices = []
                monitor_failure = "Monitor notice delivery failed; addressed condition state is unknown."

        context = health_context
        notices = list(health_notices)
        if monitor_failure:
            notices.append(monitor_failure)
        if monitor_notices or monitor_warning:
            monitor_text = "\n".join([
                *(line for line in monitor_lines(monitor_notices) if line),
                *([monitor_warning] if monitor_warning else []),
            ])
            if not brief_source:
                context, board_mode, board_count_notice = assemble_session_start_context(
                    {**health_sections, "extra": _join_sections(extra_section, monitor_text)},
                    board_text,
                    board_titles,
                    board_count,
                )
                context = _join_sections(_context_protocol(), context)
            notices = list(base_health_notices)
            if monitor_failure:
                notices.append(monitor_failure)
            if board_count_notice:
                notices.append(board_count_notice)
            if monitor_notices:
                noun = "condition" if len(monitor_notices) == 1 else "conditions"
                notices.append(f"Monitor addressed {len(monitor_notices)} {noun} to this session.")

        if context or notices:
            output = {
                "hookSpecificOutput": {
                    "hookEventName": "SessionStart",
                    "additionalContext": context,
                }
            }
            if notices:
                output["systemMessage"] = " ".join(notices)
    except Exception as error:
        failure_without_assembled_brief = output is None
        command = CONTEXT_SHOW_COMMAND.format(
            session_option=f" --session {sid}" if sid else ""
        )
        failure = (
            f"brief failed: {type(error).__name__} at {stage}; "
            f"re-read with {command}."
        )
        if output is None:
            output = {
                "hookSpecificOutput": {
                    "hookEventName": "SessionStart",
                    "additionalContext": failure,
                }
            }
        else:
            specific = output["hookSpecificOutput"]
            context = specific.get("additionalContext")
            specific["additionalContext"] = _join_sections(
                context if isinstance(context, str) else "", failure
            )
    finally:
        # Emission is deliberately outside the catch-all above. Once health has been
        # assembled, no exception in supplemental notice work can swallow it.
        board_emission_id = secrets.token_hex(16)
        if output is not None and sid:
            context = output.get("hookSpecificOutput", {}).get("additionalContext")
            if isinstance(context, str):
                context = _with_full_context_pointer(
                    _with_compact_first_act(context, payload.get("source"), sid), sid
                )
                output["hookSpecificOutput"]["additionalContext"] = context
                if (
                    not failure_without_assembled_brief
                    and bottega is not None
                    and cwd is not None
                    and inbox_env is not None
                ):
                    try:
                        _record_injection(
                            bottega,
                            cwd,
                            inbox_env,
                            sid,
                            payload.get("source", "startup"),
                            context,
                        )
                    except Exception as error:
                        print(
                            f"session-brief: injection recording failed: {error}",
                            file=sys.stderr,
                        )
        if output is not None:
            specific = output.get("hookSpecificOutput", {})
            context = specific.get("additionalContext")
            if isinstance(context, str):
                record_emission(payload, "additionalContext", context)
            message = output.get("systemMessage")
            if isinstance(message, str):
                record_emission(payload, "systemMessage", message)
            sys.stdout.write(json.dumps(output) + "\n")
            sys.stdout.flush()
            message = output.get("systemMessage")
            if missing_session_brief_notices and isinstance(message, str) and all(
                notice in message for notice in missing_session_brief_notices
            ):
                _acknowledge_missing_session_brief_notices()
        emitted_board_ids = (
            _emitted_board_ids(output, board_text, board_ids) if board_mode == "full" else []
        )
        if emitted_board_ids and inbox_env is not None and bottega is not None:
            try:
                subprocess.run(
                    [
                        bottega, "board", "delivered",
                        ",".join(str(item) for item in emitted_board_ids),
                        "--session", sid, "--point", "session-start",
                        "--emission", board_emission_id,
                    ],
                    env=inbox_env,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=acknowledgement_timeout,
                    check=False,
                    cwd=cwd,
                )
            except Exception:
                pass
        if monitor_notices and inbox_env is not None:
            try:
                completed = subprocess.run(
                    _monitor_ack_command(bottega, monitor_notices),
                    env=inbox_env,
                    capture_output=True,
                    text=True,
                    timeout=acknowledgement_timeout,
                    check=False,
                )
                # The acknowledgement owns the notice-id grammar and names every id
                # it refused. It runs after this hook has answered the harness, because
                # an id may only be acknowledged once its notice was emitted to its
                # consumer, so the names go to stderr rather than into the context.
                # A refused id is left unacknowledged, so it repeats on the next claim
                # instead of disappearing.
                refusals = acknowledgement_refusals(completed.stdout)
                if refusals:
                    print(
                        "session-brief: the monitor notice acknowledgement refused "
                        + "; ".join(refusals)
                        + "; inspect the notice producer.",
                        file=sys.stderr,
                    )
            except Exception:
                pass
        _kill(resumes_p)
        _kill(inbox_p)
        _kill(waiting_p)
        _kill(context_p)
        _kill(monitor_p)
        _kill(board_p)
        _kill(brief_p)
        if capability_dir:
            shutil.rmtree(capability_dir, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
