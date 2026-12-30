---
description: Docs, canon store, workflows and resume briefs.
paths:
  - orchestrator/src/**/docs.ts
  - orchestrator/src/**/doc-commands.ts
  - orchestrator/src/**/canon*.ts
  - orchestrator/src/workflow/step-catalogue*.ts
  - orchestrator/hooks/session-brief.py
  - orchestrator/hooks/session-start.py
---

# Docs

User docs are markdown facts about an installation, held in the document store rather than baked into code. Scopes are `DOC_SCOPES` in `shared/docs.ts`: `global` applies everywhere; `project`, `agent`, and `job` each name a registered subject; `stack` names a register stack, and its documents serve every project on that stack; `resume` names a project as its subject (the epic is the slug; a brief the session-brief job writes uses `auto-<task key>`); `machine` and `global` have no subject.

**Canon rows are scope `canon` and hydrate into the tree.** Canon is stored in `orchestrator.db`, edited through `bottega doc` under write-time gates, and hydrated by script into each project's committed files. Estate facts stay in the doc store and are never hydrated. Worker prompts receive canon through the pack (global always-on rows, then the project's, then a context index) and job documents whose delivery is `inject`. `setDoc` refuses `inject` for project and global documents: an instruction is canon, and anything else is fetched on demand. Agent, machine and resume documents never enter a worker prompt.

**The scheduled canon job lands its own copy without a review.** `orchestrator/src/canon/canon-exact-copy.ts:decideCanonExactCopy` is the only decision that admits a pull request without a recorded review, and the push check, the creation and the merge all call it. It judges the merge result with the landing branch, not the branch tip, because Git can combine a landed edit on other lines of the same file. A failed read is never an exact copy. Do not add a second path around review admission.

**Shared workflows follow the landing branch.** Production is in `orchestrator.db`; hydrate commits its mirror to `.agents/workflows` and `.agents/workflow-steps`. Import drafts require the landing merge base and refuse unchanged-file reversions. A new workflow step setting lands in two pull requests: parser support first, then step files after it reaches the landing branch; import refuses an unknown step key. Hydrate protects files matching neither production nor newest draft, naming the import or `--discard` remedy. `bottega pr merge` and `bottega machine update` import main and promote matching drafts catalogue-first. Promotion requires `HEAD` on the landing branch; only the user may use `--from-operator`, recording reason and author. The drift check accepts production or newest draft; the tree check validates it. A value a step or workflow file names that the installed binary does not declare imports as a draft with a warning; promotion refuses it until code that declares it is installed, and composing from that draft refuses. Harnesses receive these review surfaces from `bottega mcp serve`.

**Agent content lives under `.agents`; `.claude` only mirrors it.** Rules and skills are real folders under `.agents`, and the same-named entries under `.claude` are symlinks to them. `.claude` otherwise holds harness state that is not content. `scripts/check-harness-mirror.ts` enforces this.

`bottega doc` manages individual docs; `export`/`import` round-trip the scoped directory layout, and `resumes` lists open resume briefs for the project containing `--cwd`. On a first run, the canon pack and the job's inject documents are inserted after worktree infrastructure and before the supplied spec, so their bytes participate in routing. Resume turns do not repeat them. Agent docs describe vendors as observed here and belong to the router and architect; machine docs describe the host. Resume briefs belong to the architect session.

`bottega mcp serve` serves project and doc tools over stdio; `bottega mcp serve --config` prints the registration object without changing it.

`hooks/session-brief.py` asks `bottega doc resumes` for the cwd and claims monitor conditions addressed to the starting session. When the resume list is non-empty it appends the list and one sentence — ask before loading on `startup`/`resume`, offer to resume on `clear`/`compact`/`fork`. Addressed monitor conditions use at-least-once delivery: a hook reads without consuming, emits, and only then acknowledges, so interruption may repeat a notice but cannot lose one. Unowned findings stay in the monitor report. Mid-session, `hooks/orch-heartbeat.sh` reads and acknowledges the same addressed stream. An architect's next tool call runs `hooks/board-interrupt.py`, which injects due acknowledgement-required board notices, and `hooks/board-ack-guard.py` holds Stop for an unacknowledged addressed notice up to `BOARD_ACK_STOP_BLOCKS`; both skip workers and fail open. SessionStart, heartbeat, board interrupt and acknowledgement guard are the delivery paths: the machine-wide monitor does not push into a harness channel. `hooks/session-start.py` runs `bottega session start`, opening or naming the session's explore, prints a refusal's remedy, and is silent in delegated runs. Both SessionStart hooks exit `0` on an error, timeout or missing binary.

Host-pressure notices use that addressed stream. `host-pressure/host-pressure-decision.ts:decideHostPressure` attributes a sustained episode from retained samples; `resources/session-process-anchoring.ts:sessionAnchors` derives session ownership from successfully observed chains and restarts a chain when the session moves. Each session anchor is the nearest non-init ancestor in the common suffix, is suppressed when another live session shares it, and owns a sampled tree only while its recorded process start time still matches. Load owned by the recorded incarnation of a live Bottega run is attributed in the monitor but admission already handles it, so it produces no notice. A session notice names the busy processes, project, share, host capacity, waiting runs, and remedies. An unowned busy tree remains a monitor condition for the user named for its root command. Delivery refreshes the same episode condition so the monitor can show who was told and the load observed afterward.

An acknowledgement-required notice reaches only sessions already running when it was posted, and delivery stops once its acknowledgement deadline passes.

# Resume briefs

A long architect session loses its thread at a `/clear` or a compaction, so "where we are and what is next" lives outside the conversation, in the doc store, and is re-offered when a new session starts.

A resume brief is a doc at `scope = resume`, `subject = <project>`, `slug = <epic>`; a brief that `bottega session brief` writes uses `slug = auto-<task key lowercase>` and the title `Auto brief <KEY>: <task title>`, or `Auto brief <KEY>` when the title cannot be read or fails the prose check, and earlier auto briefs keep their old names. Status lives in the body's frontmatter, not in the address — a consumed brief keeps the same name so it stays readable. Frontmatter keys: `status` (`open` | `consumed`); `epic` or `task`, holding a tracker key (the epic's key, or the task's key when the work has no epic); `project`; `written` (ISO `8601`); `consumed` (ISO `8601`, absent while open). Writing an open brief refuses one without these keys or a `NEXT ACTION` line, or one that names a scratch location (`orchestrator/src/doc/doc-resume-write.ts`).

**Writing.** At a task or epic boundary, draft the brief **in the conversation as markdown**, and write it only after the user approves. Never draft-then-store-then-show; the approval must precede the write. Writes go through `set_doc`. The one exception is a brief that `bottega session brief` writes for a session that cannot be asked, before a machine sleeps or restarts: it carries `written_without_session: true`, may be stored without approval, and the user agrees before its body is read at the next start.

**Brief contents.** A brief carries only what the next session needs to take over the work. Keep a line only if the next session would act differently without it:
- the epic and where it stands now;
- the rulings still in force for the remaining work, each with the objection it overcame. A ruling that binds beyond the epic belongs in canon, not in a brief;
- work in flight or held: open `orch` job ids and what each was asked to build, an unanswered question, an open quiet window;
- pointers to the tasks, task documents and paths the next step uses;
- an explicit `NEXT ACTION` line.

Leave out what is recorded elsewhere or does not change the next step:
- landed work and how it was reached, which git, the pull request and the task record already hold;
- closed and scored runs and review rounds;
- lessons and gotchas, which are filed as a note or proposed as canon; name one only if it will hit the next step;
- specifications and designs restated in full; point to their task document instead.

**Handoff material.** A brief names no scratch location: no session scratchpad, temporary directory or run artifact. A scratchpad is private to its session, and run output ages out after `KEEP_RUN_FILES_DAYS`. Before the brief is written, anything the next session needs beyond it goes on the epic's task as a task document (`bottega task doc put <KEY> --role <type> --body-file <path>`). That includes a specification to build from, a survey or run result to build on, measurements still to take, and landing steps. The brief names that document by its task-document reference.

**Resuming.** The SessionStart hook lists open briefs; it does not inject a body. The agent reads the list, asks which (or offers the single one), fetches it with `get_doc`, then consumes it with `consume_doc` (or `bottega doc consume`), which flips `status`, stamps `consumed` and hands the consuming session the author's owed runs: live, pending a score, or still holding a branch or run resource. Finished runs stay with the author, and `bottega session adopt <author>` moves them explicitly. It reports any owed run it could not move; `set_doc` refuses that flip. Declining must not consume anything.
