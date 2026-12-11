---
description: The subagent gate, loopback dashboard and published score trends.
paths:
  - orchestrator/hooks/block-agent.py
  - orchestrator/src/**/metric*.ts
  - orchestrator/src/**/serve.ts
---

# The subagent gate

Claude-subagent blocking is opt-in per user and off by default. Set it with `bottega machine settings subagents`. While on, `hooks/block-agent.py` gates and logs spawns; while off, it does neither.

**Web work is allowed while blocking is on, but it declares itself** — `NEEDS-WEB` in the opening of the prompt or description. A quoted excerpt deeper in the prompt does not count.

**A URL is not a declaration.** Quoting a link decides nothing about the network; it is noted in the log and nothing more.

**Denial happens on `PreToolUse` only.** `SubagentStart` carries no prompt to judge and its schema rejects a permission decision outright. It is audit-only. Everything the gate does not deny is recorded too, including `Workflow`.

The declaration is not a lock. Anyone can write `NEEDS-WEB`, and preventing that is not the point: writing it is deliberate and recorded, so a habit of declaring web work that is not web work shows up in `bottega run spawns`. There is no rewording path — one deliberate act is auditable, three rewordings are not.

**A denial has to name a route that exists,** never forbid the only one.

**While the gate is on, every spawn is logged, allowed and denied alike.** A gate that cannot report what it let through cannot be tuned.

For this Claude adapter, the architect's web-capable path for the required pre-spec research is a Claude subagent whose prompt begins `NEEDS-WEB`. The root canon states the harness-neutral requirement and puts the resulting ruling in the spec; this is the adapter-specific mechanism that performs it here.

# The dashboard lives in hub and is loopback-only

This concern routes and scores. It does not draw a page.

`bottega dashboard start` shows routing, agent health, the score matrix and the run list beside the work the runs were spent on. What hub reads is published deliberately, never by opening `orchestrator.db`. There is one `scoreboard()`, and hub renders what it returns rather than deriving its own. **Two pages must never both compute a score.**

**`--scorer` is the session gate's one named exception.** The gate exists so an agent cannot judge a run it never read; a person clicking a verdict has the output on screen. Recording who judged it makes it auditable: dashboard verdicts land as `scored_by = hub-dashboard`.

Hub binds loopback (`127.0.0.1`) because the payload hands out the full text of every prompt and every reply and accepts an unauthenticated POST that writes scores. On a shared network that is both a reader of the repos and a writer of the one table here that is supposed to be evidence.

# Four lenses, and reading the trend

The ratio is reported against four denominators (`LENSES` in `metric.ts`), because each is wrong in its own direction and agreement between them is the only real signal: per task (blind to work carrying no ticket), per product line (rewards volume), per commit (commit habit rather than effort), per file touched (depth of change).

**Files are categorized, not filtered.** Generated output has to come out whatever else happens. Tests are their own category rather than deleted. Docs and config are separated for the same reason: the mix is itself information.

**Spend is split canon vs untracked.** Work outside the registered repos ships no task key, so counting it against a canon denominator inflates the ratio against work it never touched. It is reported on its own instead of divided by something it did not contribute to.

The repo a message belongs to comes from its own cwd, with a numbered-clone suffix stripped.

The ratio's direction compares the **halves of the window**, not consecutive days. Each half is totaled and divided once rather than averaged over daily ratios. The calendar midpoint of the window divides the halves; excluded days do not move that boundary. Two kinds of day cannot be read as a ratio: today (spend accrues in real time while commits land later), and a day with tasks but almost no tokens (a gap, not efficiency; the threshold scales to the window's own median). Both are still drawn so the chart never hides what it did not use. Lower is better. Inside the noise these bursts generate, a small change is reported as flat; with few tasks in either half it says unknown.

The chart itself — panels, hover, stacking — belongs to hub.
