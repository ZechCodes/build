# Workspace location security checklist

Scope: storing one project's new managed workspaces outside the primary
workspace root. Mounting drives and moving existing workspaces are out of scope.

Bridge tests are in `bridge/src/workspace/storage_tests.rs`,
`bridge/src/app/tests/workspace_location.rs`,
`bridge/src/app/secret_storage/tests.rs`, `bridge/src/mcp.rs` and
`bridge/src/reviews/maintenance/workflow_tests.rs`; command tests are in
`tools/buildctl/tests/test_workspace_location.py`.

**Score: 100/100 at `165c324ea`, 2026-12-24.** All 18 controls are shown. Every
test named below passed on that commit in focused runs, except
`partial_checkout_removal_keeps_turns_out_of_the_surviving_root`. That one passed
in the full bridge suite on `1a1f1e6cf` (GitHub run `51647742851`), and the code
it covers is the same in both commits. That `buildctl` is the setting's only
writer was checked by reading the code. The full bridge suite was not run on
`165c324ea`.

| Control | Evidence |
| --- | --- |
| Only the local operator can set a location. No RPC, MCP tool or client value selects a path. | The setting has one writer, `buildctl`. `a_client_cannot_choose_where_a_workspace_goes`, `a_path_in_a_create_workspace_call_goes_no_further_than_the_parser`. |
| A location cannot overlap bridge state, the secret vault, the primary root or another location. | `test_unsafe_paths_are_refused`, `test_every_bridge_state_directory_is_refused_as_an_overlap`, `test_prod_and_shared_worktrees_are_refused`, `invalid_settings_refuse_only_the_projects_they_name`. With a location in the vault, the vault stays closed: `secrets_startup_degrades_for_a_workspace_location_in_the_vault`. |
| Symlinks cannot redirect a location or a project directory inside it. | `test_unsafe_paths_are_refused`, `a_redirected_project_directory_is_refused`. |
| Other local users cannot write to a new location. | `test_a_directory_owned_by_someone_else_is_refused`, `test_a_new_location_is_private_whatever_the_umask`, `test_unsafe_paths_are_refused`. |
| A directory left at a missing drive's path is not trusted. | `a_stray_directory_does_not_stand_in_for_the_drive`, `test_a_known_location_with_its_drive_missing_is_not_recreated`. |
| A missing drive refuses new and resumed work without fallback. | `a_missing_drive_refuses_new_work_and_keeps_old_workspaces`, `a_reservation_cannot_resume_without_its_drive`, `creating_without_the_drive_is_refused_with_no_fallback`. |
| Removal and reclaim stay inside the root that owns the workspace, on the directory first registered. | `retry_and_removal_are_contained_in_each_root`, `a_replaced_location_is_not_trusted_for_removal`. |
| One project's location grants nothing to another project. | `another_projects_directory_in_the_location_is_ignored`, `a_reservation_in_another_projects_location_is_refused`. |
| Damaged settings or a damaged location cannot hide unrelated workspaces. | `unreadable_settings_refuse_new_work_and_keep_old_workspaces`, `a_damaged_location_costs_only_its_own_workspaces`. |
| A missing drive never counts as deleted work: conversations, Git registrations and closed reviews' commits are kept. | `a_restart_without_the_drive_keeps_its_conversations`, `losing_the_drive_while_running_archives_nothing`, `cleaning_up_without_the_drive_keeps_its_checkouts`, `a_closed_review_keeps_its_commits_while_its_drive_is_away`. |
| Deleting a workspace in a location still clears its records. | `deleting_a_placed_workspace_clears_its_registration`, `a_checkout_deleted_from_a_connected_drive_still_retires_its_run`. |
| In a location, a lock a user made on any checkout refuses every kind of deletion before a file or record is removed. | `workspace_location/locks.rs`: `a_users_lock_on_the_first_checkout_keeps_every_file`, `a_users_lock_on_a_later_checkout_keeps_the_earlier_ones`, `done_stops_at_a_users_lock_before_recording_anything`, `reclaim_stops_at_a_users_lock`, `project_deletion_stops_at_a_users_lock_before_it_starts`, `removing_one_directory_stops_at_a_users_lock`. |
| Cleaning up a failed creation refuses the same way, with or without a journal, and when it is settled later. | `workspace_location/locks/failed_creation.rs`: `rolling_back_a_journaled_creation_stops_at_a_users_lock`, `settling_a_failed_creation_stops_at_a_users_lock`, `rolling_back_without_a_journal_stops_at_a_users_lock`. |
| A lock whose owner cannot be verified refuses the same way. | `a_lock_that_cannot_be_verified_keeps_every_file`. |
| A location that loses its marker while the bridge runs, or shows another drive's, keeps that protection: every removal refuses before it takes a file. Where checkouts are removed one at a time, each is checked against the known roots again just before its files. | `workspace_location/locks/lost_marker.rs`: `deletion_stops_when_the_marker_is_lost`, `done_stops_when_the_marker_is_lost`, `reclaim_stops_when_the_marker_is_lost`, `removing_one_directory_stops_when_the_marker_is_lost`, `project_deletion_is_not_admitted_without_the_marker`, `preparing_a_project_deletion_stops_when_the_marker_is_lost`, `project_deletion_without_a_store_stops_when_the_marker_is_lost`, `retrying_a_recorded_project_deletion_stops_when_the_marker_is_lost`, `a_placed_checkout_is_kept_when_neither_marker_nor_settings_can_be_read`; `workspace_location/locks/failed_creation.rs`: `rolling_back_a_journaled_creation_stops_when_the_marker_is_lost`, `settling_a_failed_creation_stops_when_the_marker_is_lost`, `rolling_back_without_a_journal_stops_when_the_marker_is_lost`. Lost after every checkout passed: `removing_one_directory_checks_the_marker_again_before_its_files`, `a_drive_swapped_before_the_final_check_keeps_the_checkout`, `project_deletion_checks_the_marker_again_before_each_checkout`, `project_deletion_without_a_store_checks_the_marker_again`, `settling_a_failed_creation_checks_the_marker_again`, `rolling_back_without_a_journal_checks_the_marker_again`. |
| Deletion clears only locks Build made; elsewhere a hand-made lock still refuses at Git. | `builds_own_locks_say_so_and_do_not_stop_deletion`, `partial_checkout_removal_keeps_turns_out_of_the_surviving_root`. |
| A project is not deleted while some of its workspaces cannot be seen. | `project_deletion_waits_for_a_missing_workspace_drive`. |
| Settings are replaced atomically under the management lock and adopted only at a bridge start. | `test_set_creates_marks_and_records_the_location`, `test_nothing_changes_while_another_operation_holds_the_lock`, `a_changed_setting_waits_for_the_next_start`. |
