---
name: compact-seam
description: >-
  Schedule a clean, deferred native `/compact` (or `/compact <next step>`) at the
  end of the current Antigravity turn inside a Herdr-managed pane. Use at clean
  milestone seams (e.g., right after merging a PR wave or finishing an independent
  phase) when context is high.
compatibility: Requires Node.js >= 20 and a Herdr-managed Antigravity CLI pane (HERDR_ENV=1).
---

# Compact Seam (Herdr Self-Compact)

Schedule a clean turn-boundary `/compact` so the `Stop` hook dispatches compaction automatically once `fullyIdle=true`.

## Procedure

1. Check that the current task is at a clean milestone seam (no half-finished edits or pending background subagents) and that `HERDR_ENV=1` is active.
2. Run the bundled script relative to this skill directory:

   ```bash
   node scripts/request-compact.mjs --reason milestone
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

Outside Herdr (Windows IDE, Desktop App, or plain CLI), skip the script and suggest `/compact` directly to the user.
