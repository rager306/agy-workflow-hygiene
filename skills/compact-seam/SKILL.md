---
name: compact-seam
description: >-
  Schedule a clean, deferred native `/compact` (or `/compact <next step>`) at the
  end of the current Antigravity turn inside a `herdr-core` (`hc`) managed terminal
  (legacy `herdr` panes remain supported until the next major release). Use at clean
  milestone seams (e.g., right after merging a PR wave or finishing an independent
  phase) when context is high.
compatibility: Requires Node.js >= 20 and a herdr-core (HC_TERMINAL_ID) or legacy Herdr (HERDR_ENV=1 + HERDR_PANE_ID) Antigravity CLI terminal.
---

# Compact Seam (`herdr-core` Self-Compact)

Schedule a clean turn-boundary `/compact` so the `Stop` hook dispatches compaction automatically once `fullyIdle=true`.

## Procedure

1. Check that the current task is at a clean milestone seam (no half-finished edits or pending background subagents) and that `HC_TERMINAL_ID` is active (legacy `HERDR_ENV=1` + `HERDR_PANE_ID` remains supported with a deprecation warning until the next major release).
2. Run the bundled script relative to this skill directory:

   ```bash
   node scripts/request-compact.mjs --reason milestone
   ```

   To include the 7-rule compaction hygiene instructions (no tool calls during compaction, non-authorizing separation, verbatim red-lines/paths/errors, boilerplate deduplication for `#2407`):

   ```bash
   node scripts/request-compact.mjs --instructions --reason milestone
   ```

   To automatically resume with a follow-up step right after compaction:

   ```bash
   node scripts/request-compact.mjs --continue "Proceed with the next wave" --reason wave-boundary
   ```

   To cancel a pending request before ending the turn:

   ```bash
   node scripts/request-compact.mjs --cancel
   ```

3. Finish your turn cleanly without calling further tools. The `Stop` hook in `workflow-hygiene` will verify that the pane is idle with an empty prompt box and dispatch `/compact`.

Optional env tuning for automatic threshold compaction in Herdr:
- `AGY_HERDR_AUTO_RESUME=on` (default `on`; `0`/`off` disables) & `AGY_HERDR_MAX_AUTO_RESUMES=1` (`0..3`): when threshold auto-compact triggers while unfinished `update_steps` or an active `[GO]` task is in flight, appends a bounded `[auto-resume]` continuation prompt so `agy` resumes instead of stalling idle at `>` (capped to 1 consecutive auto-resume per user turn and skipped on finished turns so it can never loop).
- `AGY_HERDR_COMPACT_INSTRUCTIONS=on` (or custom single-line text): append compact hygiene rules to automatic threshold `/compact` dispatches.
- `AGY_HERDR_COMPACT_DELAY_SEC=240`: cache-aware idle delay before automatic threshold compaction (cancels automatically if a new user turn arrives; bypassed immediately once context reaches `AGY_HERDR_HARD_CEILING`, default `650K`).

Outside `herdr-core` / legacy Herdr (Windows IDE, Desktop App, or plain CLI), skip the script and suggest `/compact` directly to the user.
