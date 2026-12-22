# Harness default compaction security checklist

Scope: #205, wire 3.58.0 `compaction.harnessDefault`: the explicit
`"harness_default"` choice at device, project, workspace and conversation
scope, the fresh-install default, and its SPA editors. The wire, editors and
session-policy checklists continue to govern everything else.

Each control below is worth 10 points. **Score: 100/100 at `62299c2f3`**, this
branch merged with `dev` at `d130eec37`. It rests on focused gates; the full
bridge and SPA suites were not run.

**Run on `62299c2f3`.** Rust tests used Cargo's debug `test` profile
(unoptimized) and Clippy the debug `dev` profile. Every gate exited 0.

| Gate | Tests run | Filtered out |
| --- | --- | --- |
| Bridge lib, name filters | 590 passed, 3 ignored | 8,954 |
| `api_contract` | 90 passed | 0 |
| `compaction_fixtures` | 4 passed | 0 |
| `complexity_ratchet` | 2 passed | 0 |
| `http_resource_manifest` | 7 passed | 0 |
| `pi_extension` | 27 passed | 0 |
| `runtime_driver_span_guard` | 2 passed | 0 |
| Clippy, all targets, warnings denied | n/a | n/a |
| SPA production build | n/a | n/a |
| SPA, 23 selected files | 961 passed | 0 |

The lib filters cover compaction, settings, digests and conversation reset,
including `dev`'s config-write serialization tests. Two ignored tests start a
real Claude session; the third needs paths that only the pinned-Pi driver sets.

**Reused from `3448f9ab9`**, the branch before that merge, where these passed:

- Pi fixture install, 48 extension tests and typecheck: their inputs are
  unchanged.
- 34 SPA test files that do not load the Inbox modules `dev` changed.

**Added after merging `dev` at `6a70f37d6`.** That merge changed only three test
files. `node --test scripts/http-resource-coverage.test.mjs` passed 27 of 27 on
the merged tree, with no filter, once its expectations for seven changed SPA
sources were reviewed and updated. The changes add no RPC method or dispatch
target. The gates above were not repeated, because the code they cover is the
same.

| # | Control | Evidence |
| --- | --- | --- |
| 1 | Only a positive safe integer, the exact word `"harness_default"` or a provider `null` is accepted; every other word, zero and unsafe number is refused before persistence | `a_threshold_parses_tokens_or_the_harness_default_and_nothing_else`, `a_patch_sets_removes_and_selects_the_harness_default_per_provider`, `harnessDefaultCompaction.test.js` local refusals |
| 2 | Inheritance (absence) and an explicit harness default stay distinct at every scope, so a narrower scope can choose the harness default under a numeric parent | `a_harness_default_overrides_a_numeric_parent_at_every_scope`, `scopedCompactionEditors.test.js` switching tests at 360 and 1180 px, `compactionSliderLayout.test.js` under a numeric parent at 320 and 1180 px |
| 3 | Stored numeric maps hold numbers only and harness defaults live in sibling fields, so an older bridge is expected to load the files. This covers reading only: an older bridge that saves can discard the harness defaults (see Rollback) | New-bridge storage shape, tested: `stored_harness_defaults_stay_out_of_the_numeric_map_and_round_trip`, `a_harness_default_override_is_stored_beside_the_numeric_field`, `harness_defaults_reload_at_every_scope_and_leave_numeric_maps_numeric`, `an_empty_device_map_and_explicit_overrides_survive_two_loads`. Older-bridge loading: code inspection only |
| 4 | A fresh installation injects no Build threshold; existing numeric choices, legacy scalars and legacy zero keep their prior meaning, and a legacy client that echoes the unchanged scalar beside other settings changes no per-harness choice | Fresh-install and legacy-migration config tests, `a_legacy_echo_of_the_unchanged_scalar_keeps_harness_defaults`, `a_legacy_echo_of_the_unchanged_scalar_keeps_a_mixed_policy`, `a_scalar_sent_alone_is_deliberate_even_when_it_repeats_the_reported_value`, `a_changed_scalar_is_deliberate_alongside_other_settings`, `compaction_policy_migrates_legacy_once_and_preserves_an_empty_map` |
| 5 | No token count is fabricated: observations, digests, settings replies and sender context readings carry null under the harness default | `a_resolved_harness_default_reports_no_tokens`, `a_reading_carries_only_a_resolved_build_threshold`, `an_unresolved_digest_prefers_the_agents_override_to_the_device`, `harnessDefaultCompaction.test.js` "never invents a token count" |
| 6 | Under the harness default no harness launch receives a Build window, environment variable, settings merge, flag, config override or between-turn scheduling; Pi receives only an explicit marker, and compacting by hand follows each harness's own support | `claude_harness_default_injects_nothing_on_start_or_resume`, `claude_harness_default_respects_a_managed_command_block`, `codex_harness_default_injects_no_limit_on_start_or_resume`, `pi_harness_default_keeps_telemetry_and_the_command_without_a_threshold`, `pi_harness_default_keeps_the_command_off_on_unqualified_versions`, `harness_default_never_schedules_and_keeps_the_manual_command`, `pi-compaction-extension.test.mjs` marker tests |
| 7 | Current greeting authority gates the new word; an older bridge is refused locally and never receives it, and cached support is rendering evidence only | `compactionWriteError` refusal tests (including the legacy scalar), menu option gating tests, scoped editor tests against a bridge without per-harness thresholds and one without the harness default, which still saves numbers and inheritance |
| 8 | A save cannot replace the applied session policy, restart work or send a turn; running sessions keep their setting until the next start or resume | Existing `compaction_wire_saves_never_replace_the_applied_session_policy`; `a_running_session_keeps_its_policy_when_the_scope_switches_to_and_from_harness_default` |
| 9 | Cache repaint after a harness-default answer is fenced exactly as numeric answers are | Existing `compactionCache.test.js` / `compactionSettingsRace.test.js` fences; harness-default answer merge test |
| 10 | The change adds no credentials, config-file destinations, subprocess launches or live harness operations, and complexity allowances do not increase | Complexity ratchet tests, Semgrep, gitleaks and diff checks |

## Rollback

Everything here about an older bridge comes from inspecting its code at
`41e088783`. No older bridge was run against the new files.

- **While rolled back:** an older bridge ignores harness defaults. Each scope
  inherits the nearest number, or the built-in 200,000, so Build can resume
  compacting at a number.
- **An older bridge that saves:** any config save drops the device, project
  and workspace harness-default lists, except on projects it could not load.
  Saving a conversation's agent record drops that conversation's flag.
- **After upgrading again:** if those fields were dropped, the device still
  resolves to the built-in harness default, but project, workspace and
  conversation choices inherit, including from a numeric parent. Explicit
  numbers stay, as does any number a client saved through the older bridge.
- **Before rolling back:** back up the bridge config file and the conversation
  store.
- **Restoring choices:** after upgrading again, set any missing harness defaults
  individually, using the backup as a reference. Restoring the whole backup
  would undo later config and conversation changes.
