# Harness default compaction security checklist

Scope: #205, wire 3.58.0 `compaction.harnessDefault`: the explicit
`"harness_default"` choice at device, project, workspace and conversation
scope, the fresh-install default, and its SPA editors. The wire, editors and
session-policy checklists continue to govern everything else.

Each control below is worth 10 points. **Score: pending the #205 gate run.**
This draft lists each control's evidence; the score is recorded only after
the bridge, SPA, scan and diff gates pass on the final revision.

| # | Control | Evidence |
| --- | --- | --- |
| 1 | Only a positive safe integer, the exact word `"harness_default"` or a provider `null` is accepted; every other word, zero and unsafe number is refused before persistence | `a_threshold_parses_tokens_or_the_harness_default_and_nothing_else`, `a_patch_sets_removes_and_selects_the_harness_default_per_provider`, `harnessDefaultCompaction.test.js` local refusals |
| 2 | Inheritance (absence) and an explicit harness default stay distinct at every scope, so a narrower scope can choose the harness default under a numeric parent | Scoped editor tests at device/project/workspace under a numeric parent; conversation override tests |
| 3 | Storage is downgrade-safe: numeric maps hold numbers only and harness defaults live in sibling provider lists an older bridge ignores | `stored_harness_defaults_stay_out_of_the_numeric_map_and_round_trip`, `a_harness_default_override_is_stored_beside_the_numeric_field` |
| 4 | A fresh installation injects no Build threshold; existing numeric choices, legacy scalars and legacy zero keep their prior meaning | Fresh-install and legacy-migration config tests |
| 5 | No token count is fabricated: observations, digests, settings replies and sender context readings carry null under the harness default | `a_resolved_harness_default_reports_no_tokens`, `a_reading_carries_only_a_resolved_build_threshold`, gauge test |
| 6 | Under the harness default no harness launch receives a Build window, environment variable, settings merge, flag, config override or between-turn scheduling | Claude, Codex and Pi harness preparation/apply tests |
| 7 | Current greeting authority gates the new word; an older bridge is refused locally and never receives it, and cached support is rendering evidence only | `compactionWriteError` refusal tests, menu option gating tests, scoped editor old-bridge test |
| 8 | A save cannot replace the applied session policy, restart work or send a turn; running sessions keep their setting until the next start or resume | Existing `compaction_wire_saves_never_replace_the_applied_session_policy` and the pending-change observation |
| 9 | Cache repaint after a harness-default answer is fenced exactly as numeric answers are | Existing `compactionCache.test.js` / `compactionSettingsRace.test.js` fences; harness-default answer merge test |
| 10 | The change adds no credentials, config-file destinations, subprocess launches or live harness operations, and complexity allowances do not increase | Complexity ratchet tests, Semgrep, gitleaks and diff checks |
