#!/usr/bin/env bun
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
/**
 * The brand name is written in ONE place, and this is what makes that true.
 *
 * a sibling project's own guard is the precedent and its reasoning is the whole argument:
 * a brand module nobody is obliged to use collects leaked literals until the
 * rename it existed to make cheap is a hunt through twenty files. The module is
 * only load-bearing if something fails when the literal appears elsewhere.
 *
 * PROSE IS EXEMPT, CODE IS NOT — and a COMMENT IS PROSE. Markdown is where the
 * name is supposed to be said, and so is the comment above a function
 * explaining what bottega does with the thing it returns. A check that forbade
 * that would make the code worse to satisfy a rule about literals: it caught
 * nine explanatory comments on its first real run and not one actual leak.
 *
 * What the rule is actually for is a literal used as DATA — a hardcoded
 * `'bottega'` in a list of projects, a path built from the name, a title
 * string. Those are what make a rename a hunt. So comment lines are skipped and
 * code lines are not.
 *
 * The frozen exceptions are named in `shared/brand.ts` and honored here.
 * Renaming one of those is a migration with a rollout.
 */
import { Glob } from 'bun'
import { PLATFORM_NAME, PLATFORM_SLUG } from '../shared/brand.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const { workspaces } = JSON.parse(readFileSync(`${ROOT}/package.json`, 'utf8')) as {
  workspaces: string[]
}

/** Where the name is allowed to be a literal, and why. */
const ALLOWED = new Set([
  // The module whose entire job is to hold it.
  'shared/brand.ts',
  // This file, which has to mention it in order to look for it.
  'scripts/check-brand.ts',
  // The root manifest and each declared workspace manifest: read by tooling before any import exists.
  'package.json',
  ...workspaces.map((workspace) => `${workspace}/package.json`),
  // The checkout-free installer must name the private repository before it can load brand code.
  'install.sh',
  'bin/bottega',
  // The ops installer hands off to the front door on non-macOS before brand code can load.
  'ops/install.sh',
  // The launchd shell installer must name both its executable path and Linux hand-off command literally.
  'hub/bin/install-launchd.sh',
  // This policy test intentionally uses a project whose name happens to match the platform slug.
  'orchestrator/src/run/run-mcp-attachment.test.ts',
  // These characterisation names must preserve the externally filed repository issue identity.
  'orchestrator/src/pull-request/pr-post-landing.test.ts',
  'orchestrator/src/release/release-required-lineage-git.test.ts',
  // The architecture manifest must name the platform-derived release entry by its exact path.
  'scripts/architecture-release.ts',
  // The generated release-rung snapshot preserves externally registered probe URLs verbatim.
  'scripts/quality/release-rungs.json',
  // The binary smoke locks the externally persisted worker MCP identity to its ruled literal.
  'scripts/smoke-binary.ts',
  // The UI architecture manifest names workspace packages to enforce their boundaries.
  'scripts/architecture-ui-layers.ts',
  // This Storybook fixture demonstrates the external command text and may import only its subject.
  'hub/ui/src/form-layout/form-layout.stories.tsx',
  // This Storybook fixture shows a real remedy command and may import only its subject.
  'hub/ui/src/toast/toast.stories.tsx',
  // Shell recipes invoke the front-door executable by its PATH name and cannot import the slug.
  'local-stack/bin/gx10-install.sh',
  'ops/bin/projects-morning-refresh.sh',
  // Hook programs cannot import the TypeScript brand module; these command-facing hooks
  // must name the front-door executable while the legacy command migration is in flight.
  'orchestrator/hooks/block-agent.py',
  'orchestrator/hooks/board-ack-guard.py',
  'orchestrator/hooks/board_hook_common.py',
  'orchestrator/hooks/context-precompact.py',
  'orchestrator/hooks/git-guard.py',
  'orchestrator/hooks/heartbeat-guard.py',
  'orchestrator/hooks/heartbeat-decision.py',
  'orchestrator/hooks/heartbeat-remind.py',
  // Shared by command-facing hooks that must locate the checkout's front-door executable.
  'orchestrator/hooks/hook_paths.py',
  'orchestrator/hooks/hook_override.py',
  'orchestrator/hooks/hub-import-guard.py',
  'orchestrator/hooks/orch-heartbeat.sh',
  'orchestrator/hooks/protect-main-checkout.py',
  'orchestrator/hooks/registered_scope.py',
  'orchestrator/hooks/stop-summary.py',
  'orchestrator/hooks/session-brief.py',
  'orchestrator/hooks/test-substance-guard.py',
  'orchestrator/hooks/process_heartbeat_shell.py',
  'orchestrator/hooks/process_heartbeat_timeout.py',
  'orchestrator/hooks/test_commit_msg_hook.py',
  'orchestrator/hooks/test_heartbeat_notices.py',
  'orchestrator/hooks/test_hook_override.py',
  'orchestrator/hooks/test_heartbeat_remind.py',
  'orchestrator/hooks/test_session_brief_context.py',
  'orchestrator/hooks/workflow-cursor-reminder.py',
])

const NAME = new RegExp(`\\b${PLATFORM_NAME}\\b|\\b${PLATFORM_SLUG}\\b`, 'i')

const leaks: string[] = []
for (const rel of new Glob('**/*.{ts,tsx,js,mjs,json,py,sh}').scanSync({ cwd: ROOT })) {
  if (rel.includes('node_modules') || rel.startsWith('.git/') || rel.startsWith('hub/web/dist/'))
    continue
  // Run artifacts are gitignored vendor output, not source: a sandboxed worker's
  // session context quotes the canon that opens with the name. Policing them
  // would keep this check red after every run and teach everyone to skip it.
  if (rel.startsWith('orchestrator/runs/')) continue
  if (ALLOWED.has(rel)) continue
  // A lockfile records dependency names it did not choose.
  if (rel.endsWith('bun.lock') || rel.endsWith('package-lock.json')) continue

  const src = readFileSync(`${ROOT}/${rel}`, 'utf8')
  src.split('\n').forEach((line, i) => {
    if (!NAME.test(line)) return
    // A workspace import names the package protocol declared in package.json; source cannot
    // interpolate an imported brand constant into a module specifier.
    if (/['"]@bottega\/hub-(?:data|site|ui|util|views)\//.test(line.trim())) return
    // A comment is prose: see the header. `*` covers block-comment
    // continuation lines, which is how most of these are written.
    const t = line.trim()
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || t.startsWith('#')) return
    // A PATH is where this machine keeps the checkout, not a use of the brand.
    // Those move when the directory moves and are not the leak this looks for.
    if (line.includes('/Projects/')) return
    leaks.push(`${rel}:${i + 1}\n    ${line.trim().slice(0, 110)}`)
  })
}

if (leaks.length) {
  console.error(
    `the platform name belongs in shared/brand.ts and nowhere else in code —\n` +
      `${leaks.length} literal(s) found:\n\n${leaks.join('\n')}\n\n` +
      `Import PLATFORM_NAME instead, or add a reason to ALLOWED in this file.`,
  )
  process.exit(1)
}
console.log(`brand   ${PLATFORM_NAME} is written once, in shared/brand.ts`)
