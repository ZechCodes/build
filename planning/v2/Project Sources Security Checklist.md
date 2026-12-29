# Project sources security checklist

Scope: every client-named Git remote and source folder a project verb hands to
git or writes into a project (#228): `project.create`, `project.add_source`,
`project.update_source`, `project.set_remote` and `workspace.add_directory`;
and the fetch and fast-forward that keep a source's base branch in step with
its remote (#267: the service, a workspace cut, `project.sync_source`).
Project file browsing and editing (#359: `fs.tree`, `fs.read`, `fs.write` with
`project_id` + `source_id`) are also in scope: their roots come only from the
requested project's registered sources, never a client-supplied host path.
Scoped directory creation and binary uploads (#391: `fs.createDirectory`,
`fs.uploadBegin`, `fs.uploadChunk`, `fs.uploadFinish`, `fs.uploadAbort`) and
empty file creation (#433: `fs.createFile`) use the same server-resolved
project/workspace roots and are also in scope.
A remote reaches git as a process argument, never through a shell, so the
threat is git reading the text as something other than a location.

| Control | Evidence |
| --- | --- |
| Git is never run through a shell; every remote and path is its own argument. | `bridge/src/lifecycle/projects.rs` and `bridge/src/lifecycle/source_update.rs` spawn `git` with `Command` args only; `git clone`, `git remote add` and `git remote set-url` get `--` before the positional remote. |
| A remote git would read as an option (`--upload-pack=…`, `-oProxyCommand=…`, `--mirror=…`) is refused on the bridge, before git runs. | `a_remote_git_would_read_as_an_option_is_refused`, `add_source_refuses_a_remote_git_would_read_as_an_option`, `set_remote_refuses_a_remote_git_would_read_as_an_option`, `add_directory_refuses_a_remote_git_would_read_as_an_option`, `a_hostile_remote_is_refused_before_git_sees_it`. Each fails without the check: git ran `--upload-pack` and `--mirror` as options. |
| An ssh user, host or port git would hand to `ssh` as an option (`ssh://-oProxyCommand=sh/x`, `git@-oProxyCommand=sh:x`, a dash after `user@`) is refused by Build's own check, not left to git's. Git percent-decodes an ssh url's user, host and port first, so any `%` there (`ssh://%2DoProxyCommand=sh/x`) is refused too. | `an_ssh_host_user_or_port_git_would_read_as_an_option_is_refused`, `an_ssh_authority_git_would_percent_decode_is_refused`. |
| A transport helper that runs a program (`ext::`, `fd::`) is refused. | `a_transport_helper_that_runs_a_program_is_refused`, `project_create_refuses_a_hostile_remote_in_its_sources_or_its_origin`. |
| A second argument or config line cannot be smuggled in (whitespace, newline, NUL, control characters). | `a_second_argument_or_line_cannot_be_smuggled_in`. |
| Only https, http, ssh, git and file urls, `user@host:path` and absolute paths are accepted; the length is capped. | `the_remotes_people_clone_from_are_accepted_trimmed`, `a_remote_that_names_nowhere_git_should_go_is_refused`. |
| The check is also inside the git mutations, so a caller that skips the verb-level check still cannot pass an option. | `the_git_that_takes_a_remote_refuses_one_that_reads_as_an_option`. |
| A source folder named by a client must exist, be a directory, be canonical, and not hold or sit inside any registered source, whether added or moved. | `usable_source_move` and `source_request` both go through `canonical_source_path` and the overlap check; `a_later_source_moves_to_another_folder_held_to_the_same_checks_as_adding_one`. |
| The project's home folder (first source) cannot be moved by an edit. | `a_later_source_moves_to_another_folder_held_to_the_same_checks_as_adding_one`. |
| A base branch must be a valid branch name, not an option or revision expression, and must exist in the checkout. | `a_base_branch_must_be_a_branch_the_checkout_has`, `a_base_branch_is_one_the_checkout_has_and_the_first_sources_is_the_projects`. |
| A refused edit writes nothing: every part is proved before the remote is written. | `a_refused_base_leaves_the_remote_unwritten`. |
| A remote change reaches only checkouts cut from that source. A workspace `origin` changed by hand is left alone, and a symlinked `.git` is not followed. | `a_remote_moves_the_checkout_and_the_copies_that_still_named_the_old_one`, `a_checkout_whose_git_directory_is_a_symlink_is_not_followed`, `a_remote_moves_existing_workspace_copies_that_still_named_the_old_one`. |
| A workspace checkout git will not rewrite is never passed off as moved: its `origin` is read back after every write, and the answer's `checkouts_failed` names it (workspace, path, git's reason) so the SPA can say it is still on the old remote. Nothing is rolled back. | `a_checkout_git_cannot_rewrite_is_reported_and_the_rest_still_move`, `a_checkout_that_keeps_its_remote_when_it_is_taken_off_is_reported`, `a_workspace_copy_git_cannot_rewrite_is_named_in_the_answer`; `names the workspaces a remote change could not reach` (`spa/test/projectSettings.test.js`). |
| A source label is one bounded line with no control characters. | `an_edit_names_a_real_source_and_something_to_change`. |
| Everything a source row carries is escaped when the SPA paints it. | `escapes what the project record carries` (`spa/test/projectSettings.test.js`); the cards render every value through `esc`. |
| A base sync fetches only from a url Build would accept from a client: the one git resolves (after `url.<base>.insteadOf`) is held to `usable_remote_url` before git fetches, and the remote's name is checked against git's rules and placed after `--`. | `a_remote_git_would_rewrite_into_a_helper_is_refused_before_git_fetches`, `a_remote_that_reads_as_an_option_is_refused_before_git_fetches` (`bridge/src/source_sync/tests.rs`). Each fails without the check. |
| A base sync passes no client text where git reads options: the base branch is checked as a branch name and handed over only inside a full `refs/heads/…` / `refs/remotes/…` name. | `a_base_branch_git_would_read_as_an_option_is_refused`. |
| A base sync cannot lose work: fetch has no `+`, the checkout moves only by `merge --ff-only --no-overwrite-ignore` when clean, and a ref moves only by compare-and-swap `update-ref`. Local commits, uncommitted or staged changes, an untracked or ignored file the fast-forward would overwrite, a branch checked out in another worktree, and a ref that moved meanwhile are left as they are. A cut branches from the fetched commit only when that checkout would go through, found without writing to it (#271). | `a_base_with_commits_the_remote_does_not_have_is_left_alone`, `uncommitted_changes_in_the_base_checkout_are_never_touched`, `staged_changes_count_as_uncommitted`, `an_untracked_file_the_fast_forward_would_overwrite_is_kept_and_named`, `an_ignored_file_upstream_starts_tracking_is_kept_byte_for_byte` (fails without `--no-overwrite-ignore`: the file is replaced), `a_base_checked_out_in_another_worktree_is_left_alone`, `a_ref_that_moves_between_the_read_and_the_swap_is_not_overwritten`, `uncommitted_changes_keep_the_cut_on_the_base_and_say_why`, `an_untracked_file_upstream_adds_keeps_the_cut_on_the_base_and_is_named`, `an_ignored_file_upstream_starts_tracking_keeps_the_cut_on_the_base`, `an_untracked_file_where_upstream_adds_a_directory_keeps_the_cut_on_the_base`, `an_untracked_file_in_a_directory_upstream_turns_into_a_file_keeps_the_cut_on_the_base`, `a_tracked_file_upstream_turns_into_a_symlink_is_not_in_the_way`. |
| A base sync never moves the base while an operation on it is part-way through in any worktree: a rebase whose `head-name` or a bisect whose `BISECT_START` names the base (a rebase detaches HEAD, so the base would otherwise read as checked out nowhere), or a merge, cherry-pick or revert in the worktree whose HEAD is the base. An operation on another branch, such as a merge stopped in an agent's workspace, does not hold the base back. | `a_merge_in_progress_is_left_alone`, `a_rebase_of_the_base_in_the_source_checkout_leaves_the_ref_alone`, `a_rebase_in_another_worktree_of_the_repository_leaves_the_ref_alone`, `a_bisect_of_the_base_leaves_the_ref_alone`, and the other way, `a_merge_stopped_in_an_unrelated_workspace_does_not_hold_the_base_back`, `a_rebase_of_another_branch_in_another_worktree_does_not_hold_the_base_back` (`bridge/src/source_sync/tests/work_in_progress.rs`). The rebase and bisect tests fail without the check; the two other-branch tests fail with it unnarrowed. |
| A base sync never leaves the checkout unusable by the user's own git: only the fetch is bound by the short deadlines, the checkout's fast-forward is let finish (capped at 10 minutes), and if the cap kills it the `index.lock` it took is removed; a lock that was there before is left. | `a_checkout_slower_than_the_local_deadline_is_let_finish` (a 40 s filter; failed with the 30 s kill), `a_checkout_killed_at_its_cap_leaves_no_lock_behind`, `a_lock_someone_else_holds_is_left_alone` (`bridge/src/source_sync/tests/slow_checkout.rs`). |
| No git a base sync starts prompts or hangs: every one (fetch, merge, `update-ref`, the reads) runs with no terminal prompt, no askpass program (git's or ssh's), stdin closed, and the whole process group killed at the deadline (10 s for a cut's fetch, 30 s for the service's and for quick local git, 10 minutes for the checkout, which a cut never starts: it leaves the checkout to the service). A remote that said it wanted a person (a password, a passphrase) is left off the timer until someone syncs by hand; one that only timed out is retried, backing off to hourly. A security key waiting for a touch reads as a timeout (OpenSSH shows its notice only on a terminal). | `a_remote_that_wants_a_password_fails_without_asking_for_one` (fails without the unattended environment: the configured askpass ran), `a_filter_the_fast_forward_runs_cannot_prompt`, `a_fetch_that_never_answers_times_out_without_needing_you`, `an_ssh_that_says_it_waits_for_user_presence_needs_you`, `a_source_that_needed_you_waits_for_sync_now`, `a_fetch_that_keeps_timing_out_is_tried_less_often`, `a_cut_that_ran_out_of_time_leaves_the_status_as_it_was`, `a_cut_leaves_a_slow_checkout_to_the_service`, `a_cut_leaves_the_checkout_and_hands_back_the_fetched_commit`. |
| A base sync runs nothing of the user's and leaves nothing running: no hooks (`core.hooksPath=/dev/null`), no submodule fetch, no automatic maintenance that could detach past the kill. | `the_fast_forward_of_the_base_checkout_runs_no_hook`, `the_fast_forward_of_a_base_ref_runs_no_hook`, `the_fetch_leaves_submodules_alone`, `a_sync_starts_no_maintenance` (`bridge/src/source_sync/tests/unattended.rs`). Each fails without its setting. |
| A base sync fetches what the base follows, not a branch assumed from its name: `branch.<base>.remote` and `branch.<base>.merge`, and never `remote.pushDefault`. | `a_base_that_tracks_a_differently_named_branch_follows_that_branch`, `a_base_that_tracks_another_remote_follows_that_remote`, `a_push_default_is_not_what_the_base_follows` (`bridge/src/source_sync/tests/upstream.rs`). |
| Credentials git echoes in a url are taken out of every sync reason before it is stored, sent or shown. | `credentials_in_a_url_are_taken_out_of_what_git_said`. |
| A sync's reason is escaped when the SPA paints it. | `escapes what a sync's reason carries` (`spa/test/projectSettings.test.js`). |
| A file scope selects a source only from the requested project's registered membership. Unknown projects and sources, including a source belonging only to another project, are refused. Git and plain folders use the same boundary. | `project_source_files_tree_read_and_write_use_the_selected_configured_root`, `project_source_files_refuse_unknown_cross_project_and_mixed_scope_ids` (`bridge/src/app/tests/filesystem.rs`). |
| Project/source selectors cannot be mixed with workspace, run or external worktree selectors, and host roots cannot be supplied to file RPCs. Legacy primary-project, run and workspace selectors remain available. | `project_source_files_refuse_unknown_cross_project_and_mixed_scope_ids`, `project_source_files_refuse_host_paths_and_traversal_without_writing`; existing `scope_tests` and filesystem/workspace tests. |
| Project file reads and writes use the shared relative-path and canonical containment fence, refusing traversal, absolute paths and leaf or ancestor symlinks outside the selected source. Refused saves leave both the selected source and outside files untouched. | `project_source_files_refuse_host_paths_and_traversal_without_writing`, `project_source_files_refuse_symlink_escape_without_writing`. |
| A project source's file root is its canonical path, so a caller that skips the fence still never holds an unresolved one. | `project_source_scope_resolves_the_canonical_root` (`bridge/src/app/fs.rs`); fails with the raw configured path. |
| A client that names the folder it opened a source at (`source_path`, #360) is refused with `conflict` by the bridge once that source has moved, for tree, read, save, directory creation, file creation and upload begin, even when the revision still matches in the new folder. `source_path` beside any other scope is refused. | `project_source_files_refuse_a_source_path_captured_before_the_source_moved` (fails without the check: the stale save lands in the moved folder), `source_path_is_refused_outside_a_project_source_scope`; `names the folder it opened so the bridge itself refuses a source that moved` (`spa/test/projectFilesSupport.test.js`). |
| A NUL byte, a `\` separator or a case variant in a project file path is a literal name: it neither reaches outside the source nor creates or replaces a file. | `project_source_files_refuse_nul_backslash_and_case_variant_paths_without_writing`. |
| Project saves retain the existing UTF-8/size limits, revision check, no-follow file opens and descriptor-relative atomic replacement, so stale saves and ancestor symlink swaps cannot redirect or overwrite edits. | `project_source_files_tree_read_and_write_use_the_selected_configured_root`, `fs_write_*` and `scoped_file` tests. |
| Saves refuse Git metadata in nested paths and worktree marker files. Tests cover mixed case, dotted and dotless I, HFS+ ignored characters and a second name for the same marker inode. Creation and uploads reserve mixed case and HFS+ variants too. | `replacement_refuses_git_metadata`, `replacement_refuses_git_aliases`, `replacement_checks_git_file_identity`, `fs_create_directory_and_file_refuse_invalid_existing_and_symlinked_paths`, `fs_upload_begin_refuses_traversal_git_symlinks_and_non_files`. |
| Directory listings omit `.GiT` and still show `.github` and `.gitignore`. | `tree_listings_omit_reserved_git_names` covers ordinary, paged and leased listings. |
| New entries require an existing parent and one plain name. Traversal, absolute paths, empty or dot segments, backslashes, NUL and case-insensitive `.git` segments are refused before any mutation. Every parent is opened descriptor-relative with no-follow directory flags. | `fs_create_directory_and_file_refuse_invalid_existing_and_symlinked_paths`, `fs_upload_begin_refuses_traversal_git_symlinks_and_non_files`; `bridge/src/scoped_upload.rs`. |
| A new file is created with `O_CREAT \| O_EXCL \| O_NOFOLLOW` relative to the pinned parent: an existing file, directory, symlink or dangling symlink at the name is refused with `already_exists`, never truncated or followed. | `fs_create_directory_and_file_refuse_invalid_existing_and_symlinked_paths` (README.md bytes unchanged, a dangling link's target never created), `fs_create_file_creates_empty_files_where_fs_write_refuses`; `Destination::create_file`. |
| A directory or upload targets only the selected registered root, including the selected source in a multi-source workspace. An upload rechecks its scope root and pinned parent before each chunk and publication. | `fs_create_directory_creates_root_and_nested_in_project_source`, `fs_create_file_creates_empty_files_where_fs_write_refuses`, `fs_create_directory_selects_one_workspace_source`, `fs_upload_scope_cannot_move_after_begin_but_abort_can_still_clean_up`, `fs_upload_finish_refuses_a_parent_symlink_swap_and_cleans_the_pinned_directory`. |
| Staging is a new same-parent file with mode 0600. The default publication atomically refuses existing destinations; replacement is atomic and rejects non-regular destinations. A complete declared size and file sync precede publication, followed by a parent directory sync. | `fs_upload_begin_stages_private_file_and_checks_size_and_destination`, `fs_upload_finish_requires_all_bytes_and_never_clobbers_a_late_target`, `fs_upload_finish_replaces_atomically_and_accepts_empty_files`; Linux `RENAME_NOREPLACE` and macOS `RENAME_EXCL` in `scoped_upload.rs`. |
| Upload size is bounded at 256 MiB and each decoded chunk at 4 MiB, with a base64 length bound before decoding. Chunks are sequential and cannot exceed the declared size; binary bytes survive publication and raw reads unchanged. | `fs_upload_chunk_enforces_order_limits_encoding_and_client_ownership`, `fs_upload_finish_publishes_three_chunk_binary_file_and_raw_read_is_exact`. |
| Upload IDs are bound to both the initiating session ID and its opening token. Another client, including one reusing the same session ID after reopening, cannot write, publish or cancel an upload. | `fs_upload_chunk_enforces_order_limits_encoding_and_client_ownership`, `fs_upload_abort_removes_staging_file_and_refuses_other_clients`. |
| Abort, failed publication and ten-minute idle expiry remove only the upload's own staging inode through its pinned directory. A reused temp name is preserved, and truncating staging cannot create a zero-filled hole in a later chunk. | `fs_upload_cleanup_preserves_a_reused_temp_name`, `fs_upload_idle_reaper_removes_only_uploads_past_ten_minutes`, `fs_upload_chunk_refuses_a_truncated_staging_file`, parent-swap and late-destination tests above. |
| Directory and file creation, Begin, Chunk and Finish refuse a reclaim-reserved root; Abort still removes only its owned staging entry. Automatic pruning holds while a live upload belongs to the workspace, including staging in ignored build directories; cancellation or expiry releases that hold. | `fs_upload_verbs_and_directory_creation_refuse_a_reserved_workspace`, `fs_upload_staging_in_ignored_directory_survives_automatic_prune`; `prune_holds` consults the in-memory upload roots under the app mutex. |
| Open uploads are bounded at eight per session and 64 globally before creating any file. Session end releases its uploads promptly off runtime workers, even while a terminal lane drains; ended tokens cannot recreate uploads, and a reopened session's uploads survive a late close. | `fs_upload_review_limits_each_session_to_eight_open_uploads`, `fs_upload_review_limits_all_sessions_to_sixty_four_open_uploads`, `fs_upload_review_closed_sessions_clean_up_without_touching_reopened_uploads`, carrier `a_late_close_from_an_earlier_opening_leaves_the_reopened_session_alone`. |
| A configured scope root may itself be a symlink; canonicalisation occurs before no-follow opens. Links inside its relative parent chain remain refused. | `fs_upload_and_entry_creation_accept_a_symlinked_scope_root`; existing parent-link refusal tests. |
| Upload staging is removed only by the upload that created it or, after that upload's process died, by the next start of the same bridge. Each upload writes a synced marker named for its ID into the bridge's own state directory before it creates staging, and removes it when it settles. The ledger is private: `upload-staging` and the process directory are opened no-follow and must be directories owned by the bridge's user with no group or other access; markers are created exclusively with mode 0600. An upload is refused when that check fails, when the marker cannot be written, when the staging directory's place cannot be read, or when the directory is not a plain absolute path that fits a marker. At start, cleanup takes only the markers earlier processes left, never the running process's own. Before any marker is acted on it verifies `upload-staging` and every entry in it named as a process names itself (a version 4 UUID of the RFC 4122 variant, in the lowercase hyphenated spelling) other than the running process's: each must be a private directory by the same check, and if one is not (a link, a file, another user's directory, one open to group or others) cleanup is reported unavailable and nothing is removed. An entry of `upload-staging` with any other name, a UUID of another version or variant included, is not opened, listed or removed. A marker is read only when it is a private regular file of the bridge's user, opened no-follow and non-blocking. Its record must be whole and as the writer writes it: at most 16 KiB, a plain absolute directory with no `.`, `..`, doubled or trailing separator, a recordable place, and the staging inode. Any other entry or record is retired without touching a source. Retiring is best effort: one unlink of the one name, not recursive and not checked, so an entry it cannot remove (a directory) stays with its process directory and is passed over again at each start. The place is the filesystem type and filesystem ID from one `fstatfs` plus the directory inode, read at staging from the descriptor the file is created through and at cleanup from the descriptor used for the unlink. Cleanup opens the recorded path with its last component no-follow (a link in an earlier component is followed), requires all three values read from that descriptor to match, and unlinks through that descriptor only an entry that is a regular file owned by the bridge's user with the recorded inode. Live settle and start-up share three outcomes: the staged file is unlinked and the marker removed; a verified mismatch (nothing or something else at the name, directory gone, not a directory, too long to open by path or in another place, no recorded place) leaves the entry and removes the marker; any other failure to read the marker, directory, place or entry, or to unlink, keeps the marker for the next start. Upload staging with no marker in this state directory is never removed, so a peer bridge's live upload on a shared root, mount or alias survives (prod and dev share project and workspace roots after a migration). The cleanup lists no directory outside the state directory and is handed no app state. **Per filesystem:** a place is recorded only on Linux, for a non-zero ID, on Btrfs (ID is the filesystem UUID folded to 64 bits with the subvolume ID mixed in: separates native snapshots and other subvolumes within one filesystem, nothing more is claimed), ext2/3/4 (the on-disk UUID folded to 64 bits, not the UUID itself), XFS (the number of the block device it is mounted from at the time) and tmpfs (a folded UUID generated when the tmpfs instance is created and shared by every mount of it; not stable across a reboot, accepted because the files do not survive one either). On every other filesystem, a zero ID, or another operating system, no place is recorded and start-up cleanup never unlinks (#69). **Limits:** the bridge removes a name only when, at check time, it is a regular file owned by the bridge's user with the recorded inode, in the directory the recorded path opens with its last component not followed, and that directory reports the recorded place; check and unlink are separate calls, and an actor able to write in that directory or its ancestors is outside the guarantee. The place comparison shows only that the directory reports the recorded type, ID and inode number. It does not show that it is the directory the upload staged in, nor the same allocation: what separates two directories is no more than the per-filesystem list says, and inode numbers can be reused, so a staging file restored under its original name into a recreated directory may be removed as the orphan it is. A writable block-level copy of a Btrfs or ext filesystem (LVM snapshot, disk image or clone made by an administrator) carries the same UUID, subvolume IDs and inodes and can match; an XFS copy is told apart only while it is mounted from a device with a different number, and matches once it holds the recorded one. The filesystem IDs were analysed from kernel source (v6.12) and documentation, not reproduced on a Btrfs snapshot, a block-level copy or across a reboot. Durability is best effort: marker writes and the directories above them are synced before staging is created, marker removal is not. Markers kept for a retry carry over between starts, so their number is not bounded by the 64 open uploads. **Not covered:** upload staging left by a bridge older than #42 that stopped mid-upload has no marker and is not cleaned up. It stays beside its destination, owned by the bridge's user with mode 0600 and at most 256 MiB, until someone removes it by hand; in a Git source it shows as an untracked file. The same holds for staging whose marker was retired with the file left: no recorded place, a place that no longer matches (including XFS whose device number changed across a reboot), or a path too long to open. A process that dies after creating upload staging and before recording its inode leaves a 0-byte `.build-upload-<uuid>.part` beside its destination, which is not cleaned up either. The age of a staging file does not prove its upload has settled. A bridge older than #27 still sweeps when it starts and can remove a newer bridge's live upload staging on a shared root, until no such bridge runs. A serving bridge acquires the state directory's advisory lock before startup can access the upload ledger. Every participating binary rejects concurrent service on that directory. An older binary without the lock must be stopped before a replacement starts. | `staging_ledger` tests. Ownership: `a_restart_removes_the_staging_an_earlier_process_left_unsettled`, `the_running_process_keeps_the_uploads_it_began`, `the_startup_entry_cleans_earlier_processes_and_spares_this_one`, `staging_with_no_marker_in_this_state_directory_is_never_removed`, `a_marker_is_written_before_the_staging_file_and_names_it`, `an_upload_is_refused_when_its_marker_cannot_be_written`, `a_settled_upload_leaves_no_marker`. Whole record: `a_marker_without_a_complete_identity_removes_no_file`, `only_a_complete_identity_makes_a_marker_a_claim`, `a_record_longer_than_a_marker_is_retired_without_a_lookup`, `a_recorded_directory_the_writer_could_not_emit_is_retired_untouched`, `a_recorded_place_the_writer_could_not_emit_is_not_a_claim`, `a_directory_is_recorded_only_as_a_plain_absolute_path`, `an_upload_id_that_is_not_a_uuid_is_never_a_marker_name`. Private ledger: `a_ledger_that_is_a_symlink_is_not_used`, `a_ledger_others_could_write_makes_cleanup_unavailable_and_removes_nothing`, `a_process_name_that_is_not_a_private_directory_makes_cleanup_unavailable`, `a_ledger_entry_no_process_names_itself_is_ignored`, `a_directory_among_the_markers_is_passed_over_and_stays`, `an_upload_is_refused_when_the_ledger_is_not_private`, `an_entry_that_is_not_a_private_regular_marker_is_retired_unread`, `a_pipe_named_like_a_marker_is_retired_without_waiting_on_it`, `only_this_users_private_regular_file_is_a_marker`, `entries_that_are_not_markers_are_retired_without_touching_any_file`. Place: `the_staged_file_in_another_directory_at_the_recorded_path_is_left`, `staging_whose_directory_is_on_another_volume_is_left`, `staging_on_another_filesystem_type_with_the_same_numbers_is_left`, `a_filesystem_without_a_verified_identity_records_no_place_and_is_never_cleaned`, `staging_is_left_when_its_directory_no_longer_gives_an_identity`, `only_a_listed_filesystem_that_reports_a_volume_gives_a_place`, `the_place_read_matches_the_c_librarys_read_of_the_same_directory`, `a_volume_is_the_two_ints_in_order_and_unsigned`, `with_nothing_standing_in_the_host_filesystem_decides` (the only ledger test that stages on the test host's own filesystem; every other one stages on a stand-in with a verified identity, `a_stand_in_filesystem_lasts_as_long_as_its_guard`), `an_upload_is_refused_when_its_directory_cannot_be_identified`, `a_staging_directory_replaced_by_a_symlink_is_not_followed`. File identity: `a_replacement_at_the_staging_name_is_left_and_its_marker_retired`, `a_staging_name_that_is_no_longer_a_regular_file_is_left`, `only_the_recorded_inode_is_owned`, `only_a_regular_file_is_owned`, `only_this_users_file_is_owned`. Three outcomes: `a_replacement_found_when_an_upload_settles_is_left_and_the_marker_removed`, `staging_that_cannot_be_inspected_keeps_its_marker_for_the_next_start`, `a_marker_whose_file_or_directory_is_gone_is_retired`, `a_recorded_directory_too_long_to_open_is_left_and_its_marker_retired`, `a_marker_that_cannot_be_read_is_kept_for_the_next_start`, `a_directory_that_cannot_be_opened_keeps_its_marker_for_the_next_start`, `a_directory_that_cannot_be_identified_keeps_its_marker_for_the_next_start`, `staging_that_cannot_be_looked_up_or_unlinked_at_start_keeps_its_marker`, `staging_that_cannot_be_unlinked_keeps_its_marker_for_the_next_start`. Through the RPC surface: `a_restarted_bridge_removes_its_own_unsettled_upload_and_no_other_staging` (three planted staging files survive start, service, abort, the idle reaper and a restart byte for byte), `a_restarted_bridge_leaves_its_unsettled_upload_where_nothing_identifies_the_directory` (no identity: abort still removes its own staging, a restart removes nothing) and `a_finished_or_reaped_upload_leaves_no_marker_for_a_restart`. `startup_cleanup_before_the_relay_dial_is_handed_no_app_state` in `main.rs`, red on the old boot sweep. `a_state_directory_owner_blocks_serve_before_startup_touches_state` and `an_overridden_task_state_directory_also_excludes_a_second_daemon` cover refusal before startup touches state. The directory syncs and the check-to-unlink window have no test. |
| User destinations cannot use the reserved staging filename namespace, including case variants on case-insensitive filesystems, so a published user file is never mistaken for staging by a person clearing leftovers by name. Startup cleanup goes by markers, not by name. | `fs_upload_reserves_staging_names_for_internal_files` (uploads, directories and files); one UUIDv4 matcher, `scoped_upload::staging_id`. |

**Status: 100/100.** All scoped upload, directory and file creation controls above are verified by the linked tests. The score counts what the rows claim: the startup row claims cleanup of upload staging this bridge marked, and names what it does not cover.


## #1040 — M0.2 project identity and location

M0.2 separates durable project keys from real home directories without changing
source containment, terminal ownership, the wire or advertised capabilities.
The per-usage inventory is [Environments Identity Audit](Environments%20Identity%20Audit.md).
These controls cover this private bridge slice; #1040 records their regression
results and the full bridge gate exit codes. The existing 100/100 score above
keeps its implemented scope; this section adds no controls for later slices.

| ID | M0.2 control | Evidence |
| --- | --- | --- |
| ENV-M02-1 | Task attachment paths remain contained by the bridge attachment store (`local_attachments_dir()`), including canonical containment. A project home/source folder is never substituted as the attachment root, and a project key is never interpreted as a containment path. | `bridge/src/app/tracker/attachments.rs::resolve_task_attachment`; `app/tests/environments_tracker_identity.rs::attachment_containment_stays_in_attachment_store` rejects a file under the project home and accepts a file in the attachment store. |
| ENV-M02-2 | Recovery resolves persisted plan/run `project_path` as an opaque key through `project_by_key`; it never registers a project from a record, even when an unresolved legacy key happens to name an existing directory. Only the resolved project's `home_path` is probed for repository availability; an unknown key retains the existing repo-missing behavior and diagnostic key. | `app/runtime/recovery.rs::{bind_recovered_project, recovery_repo_location, recover_plan, recover_run}`; `app/tests/environments_recovery_identity.rs::{recovery_binds_runs_by_key_not_path, recovery_never_adds_project_from_record, legacy_record_binds_migrated_project_only, recovery_uses_home_path_for_a_resolved_project_with_a_missing_repo}`. |
| ENV-M02-3 | Shared home directories do not merge project scratch or retained entity ownership. Opaque scratch identities hash the complete key bytes; path-derived legacy identities retain the original native path bytes and basename, including non-UTF-8 paths. Retained entities bind by exact key equality, without canonicalizing keys or finding siblings by home path. | `app/projects/conversation.rs::scratch_key`; `app/tracker/read_identities/tests.rs::captured_project_owner_keeps_non_utf8_project_path_bytes`; `app/projects/project_registry.rs::bind_retained_entities`; `app/tests/environments_project_identity.rs::sibling_scratch_dirs_differ_and_migrated_keeps_legacy_dir`; `app/projects/project_registry_tests.rs::bind_retained_entities_ignores_sibling_path`; `app/tests/environments_recovery_identity.rs::restart_recovery_preserves_sibling_run_plan_and_scratch_ownership`. |
| ENV-M02-4 | A project worker requires a live registered project home as its cwd. A retained key whose old directory still exists does not admit a worker to the project's scratch folder. The existing coordinator scratch fallback remains separate. | `app/projects/coordinator.rs::refuse_worker_without_sources`; `app/tests/environments_project_identity.rs::unbound_project_worker_cannot_start_in_scratch_when_old_home_exists`. |
| ENV-M02-5 | Both native and captured stage-diff readers select an existing recorded checkout first; fallback resolves the entity key to a registered project's home. An unresolved key is never opened as a repository, while a surviving checkout and an exact retained-key lookup to a registered home remain readable. | `app/runs/review.rs::plan_run_stage_diff`; `app/observation_reads/scopes/{capture,resolution,stages}.rs`; `app/tests/environments_stage_identity.rs::{stage_fallback_never_opens_an_unresolved_project_key, snapshot_stage_fallback_never_opens_an_unresolved_project_key, stage_reads_keep_existing_checkouts_and_resolved_project_homes}`. |

Evidence paths after the first fully qualified path are relative to
`bridge/src/`. Shared-directory admission/overlap rules, creation RPCs and
shared-source mutation invalidation remain with their owning slices.


## #522 extension — evidence by owning child

These rows are proposed by [Project workspace](Project%20Workspace%20Spec.md).
Existing scores above cover their original implemented scope only. Each owning
child must supply passing regression/gate evidence before its new rows can
count toward 100/100; planning does not satisfy these controls.

| ID | Pending control | Required evidence |
| --- | --- | --- |
| PS522-1 | Resolve exact registered project/source scope; refuse foreign, malformed, mixed selectors and caller roots before Git/PTY work. | C1/C3: project_source_git_refuses_mixed_or_moved_scope; project_source_terminal_cannot_attach_sibling; API contracts. |
| PS522-2 | Captured source location is a precondition, rechecked after waits; moved/removed sources never redirect Git, Sync base, terminal create/attach or delayed worker starts. | C1–C5: moved-source lock/startup races; lifecycle holds; existing Files precondition regressions. |
| PS522-3 | Source cache/diff/draft identity includes device/project/source/location; late replies and pushes cannot merge sibling or moved roots. | C1 source-key evidence below; C6 cache, draft and reconciliation evidence below. |
| PS522-4 (verified, C2) | Build-managed source mutations serialize with base sync without holding the app mutex; dirty/local commits and cut semantics remain intact. Shell commands are outside this lock. | `project_source_mutation_serializes_with_base_sync` and `legacy_workspace_source_mutation_serializes_with_base_sync` prove direct and lazily adopted original-source staging waits behind sync while unrelated RPCs respond; `workspace_cut_preserves_local_base_commits` and the source-sync suites prove dirty/local-commit and cut preservation. See the C2 evidence below and exact-head gate logs on #530. |
| PS522-5 | Terminal ownership/input never follows selection or path changes; source removal/movement holds for live sessions; explicit close/EOF/reconnect preserves exact identity. | C3/C7: terminal lifecycle, sibling-attach, reconnect/authority and projectWorkspaceTerminal browser tests. |
| PS522-6 | Secondary Git and plain sources emit correctly addressed file/terminal facts; plain Git refusal/unborn Git behavior is honest and new params are capability-gated. | C1 source-fact and unborn-Git evidence below; C6 Git/Files capability and browser evidence below. Terminal lifecycle/browser evidence remains C3/C7. |

### #529 (C1) evidence — original-source Git scope, source facts and subscriptions

C1 supplies its share of these rows; each row stays pending until every
owning child has added its evidence.

| ID | C1 control | Passing evidence (#529) |
| --- | --- | --- |
| PS522-1 | Every `git.*` verb and `project_source` subscription resolves `project_id` + `source_id` from server records through the resolver Files uses; unknown or foreign sources are `not_found`, mixed or malformed selectors and a `source_path` outside a project source scope `invalid_params`, before any Git runs. Terminal selectors are C3. | `project_source_git_refuses_mixed_or_moved_scope`, `project_source_git_refuses_a_plain_folder`, `project_source_subscriptions_refuse_stale_or_unknown_sources`; `project_source_git_is_announced_on_every_git_verb_with_an_example` and `project_source_changes_are_announced_with_a_scope_and_an_item` (API contracts). |
| PS522-2 | `source_path` is required on source Git scopes and on source subscriptions; a source moved after the caller captured it refuses `git.status`, `git.stage`, `git.commit` and `git.discard` with `conflict`, and neither folder changes. Once a source moves or is removed, its watcher stops, and a stale reconcile pass cannot restart it. Facts collected for it after the move come back withdrawn, and their items are not sent. Only a frame whose facts passed the post-collection check before the move can still go out, carrying the old folder's pre-move state under the old `project_source`. Revalidation after a sync-lock wait, Sync base, terminals and worker starts are C2–C5. | `project_source_git_refuses_mixed_or_moved_scope`, `project_source_subscriptions_refuse_stale_or_unknown_sources`, `a_removed_source_stops_being_watched`, `facts_for_a_moved_or_removed_source_are_withdrawn`, `a_withdrawn_source_item_is_not_sent`, `a_stale_reconcile_cannot_restart_a_removed_watcher`, `original_project_sources_drive_git_and_pushes_end_to_end` (integration). |
| PS522-3 | Every key a source scope answers is namespaced by project, source and captured path: `status_key` and status `content_key`s (`git.status`, mutation answers, pushed `git` items), the `content_key`s of `git.diff`, `git.changeset_diff` and `git.unpushed`, and `git.unpushed`'s `diff_key` and the pushed `unpushed.diff_key`; no other Git answer carries a key. So identical changes in two sources never share a key, and a moved source starts a new namespace. A source item's entity is minted from the same three and carries them as `project_source`. A subscription given any new scope (another folder, `all`, an entity, the board) drops what it held for the old one, and no frame taken under the old scope is sent once the re-scope is applied, nor once the id is unsubscribed and subscribed again. SPA cache and draft identity are C6. | `project_source_git_addresses_each_source_with_its_own_keys`, `review_550_changeset_content_keys_are_source_qualified`, `project_source_unpushed_keys_are_source_qualified`, `review_550_same_root_aliases_keep_distinct_status_keys`, `project_source_changes_keep_secondary_and_plain_roots_distinct`, `a_source_subscription_moved_to_a_new_folder_drops_the_old_folders_items`, `review_550_source_to_all_drops_source_items`, `review_550_inflight_source_repoint_drops_old_frame`, `review_550_recreated_subscription_drops_old_frame`, `original_project_sources_drive_git_and_pushes_end_to_end`. |
| PS522-6 | Secondary Git and plain sources push correctly addressed git, files and terminal facts to the subscription that names them; a plain folder refuses Git verbs and `git` subscriptions honestly; an unborn repository stages and commits its first commit with empty history; scope `all` (every older client) hears no source item; new params are gated by `git.projectSources` and `changes.projectSources`. Terminal scopes and browser coverage are C3, C6 and C7. | `project_source_changes_keep_secondary_and_plain_roots_distinct`, `project_source_git_serves_an_unborn_repository`, `project_source_git_refuses_a_plain_folder`, `original_project_sources_drive_git_and_pushes_end_to_end`; SPA `gates project source Git and change subscriptions by capability name`. |


### #531 (C3) evidence — original-source terminal ownership and lifecycle

C3 verifies the bridge terminal controls below. The combined #522 rows remain
pending for source workers, SPA consumers and integrated acceptance in their
owning children; this does not claim the whole extension is 100/100.

| ID | C3 control | Passing evidence (#531) |
| --- | --- | --- |
| PS522-1 | Explicit terminal selectors resolve registered project/source/location, refuse foreign, malformed, mixed selectors and caller roots, and check exact ownership on attach/close. Sources sharing a canonical folder cannot attach or close each other's explicitly owned shells. Existing workspace consoles retain their workspace-owned shells when their selected directory changes. | `project_source_terminal_cannot_attach_sibling`, `project_source_terminals_open_list_attach_and_close_per_source`, `workspace_terminal_starts_at_the_workspace_root_and_survives_source_selection`; 35 terminal/lifecycle tests pass. |
| PS522-2 | Source create/list/attach/close refuse captured locations that moved. Shell spawn and source move/remove admission share the app guard; an Updating reservation blocks new shells and source removal until deferred source settlement finishes. Project deletion admission and shell spawn share that guard, so an earlier admitted create cannot spawn after deletion collects retirements. | `project_source_terminal_survives_detach_not_source_retarget`, `a_source_move_in_flight_holds_new_shells_back`; the move race was red before the admission fix; `an_admitted_source_terminal_create_cannot_outlive_project_deletion` was red with a registered orphan PTY after deletion and green after the guarded recheck. |
| PS522-5 | Each explicit shell retains its source ownership and canonical cwd; terminal-ID input does not follow the UI selection. Client detach/reconnect preserves the ID and screen. Live shells, including legacy root aliases, hold source move/remove and the refusal names the shell; label changes preserve it; close then move succeeds. | `project_source_terminal_survives_detach_not_source_retarget`, `a_legacy_shell_in_a_source_folder_holds_the_source`, existing terminal reconnect/EOF/close/reaper tests in the passing 35-test runtime suite. |
| PS522-6 | Secondary Git and plain sources open/list/attach/close shells and push source-addressed tab rosters on create, close and plain-folder EOF. Source aliases have distinct explicit rows. New selectors are announced separately as `term.projectSources` in pending wire 3.21.0; legacy requests and the historical 3.20 manifest remain intact. | `project_source_shells_push_their_opening_exit_and_close_to_their_own_source`; all five `push_project_sources` tests pass. SPA `announces terminal source selectors independently of Git and Files`, `gates project source terminals only by their capability name` and `keeps terminal source scopes disabled without a compatible named greeting`; all 126 adapter/API contract checks pass, including the legacy method arrival-date regression. The SPA adapter flag is advertised-name-only; console dispatch and UI remain C7. |

The #530/#533 merge interaction is pinned by
`a_worker_held_syncing_source_accepts_a_terminal_and_keeps_both_holds`: create,
list and attach remain available while service sync waits on its Git lock;
sync actually fast-forwards without changing the shell ID or cwd. Move/remove
refusals name the shell while it is live, then the worker after shell close;
releasing the remaining worker permits movement and the old selector conflicts.
`an_admitted_source_terminal_create_cannot_cross_a_serialized_source_move`
checks an actual RPC create that passed admission before a move. Updating
refuses it during the canonical SyncLock wait and after work completes before
settlement; a fresh selector opens at the settled location. Omitting the spawn
Updating guard makes that test fail with an unexpected live PTY. Merged-tree
full-gate receipts for these controls are recorded on #531's snapshot 3.

### #530 (C2) evidence — source serialization and pinned cuts

C2 verifies PS522-4 in full and the Git/Sync base wait portion of PS522-2.
The terminal and delayed-worker portions of PS522-2 remain with their owning
children. Shell Git and OS file writes remain outside Build's shared lock.

| ID | C2 control | Passing evidence (#530) |
| --- | --- | --- |
| PS522-4 | Every resolved Git mutation uses the canonical common-Git-dir lock, including original sources addressed through legacy project/workspace aliases and linked worktrees. Source settings and base sync share that lock outside the app mutex; settings retain ordered, deduplicated old/new/workspace locks through config settlement. Cuts pin exact configured-base OIDs, preserve local commits and dirty files, and retain #271's fetched fast-forward path. | `project_source_mutation_serializes_with_base_sync` (inherited test failed before implementation), `legacy_workspace_source_mutation_serializes_with_base_sync` (failed at test-only `51412c09`, passed at `836c3c3e`), `source_settings_wait_for_base_sync_without_holding_app_mutex`, `ordered_source_mutation_locks_deduplicate_linked_checkouts`, `cut_aliases_of_a_common_git_directory_do_not_reenter_the_lock`, `cut_oid_is_pinned_before_materialization_even_with_sync_off`, `workspace_cut_preserves_local_base_commits`; exact-head source-sync/full-gate receipts are on #530. |
| PS522-2 (Git/Sync base) | Captured source location is checked after lock waits. Manual sync queues retain their original registered path/base, including legacy requests, so moving a source never redirects queued sync to the replacement folder. The optional wire precondition is announced by `sources.syncBasePath`. | `moved_source_mutation_refuses_after_sync_lock_wait`, `sync_source_captured_path_survives_queue_and_lock_wait`, `manual_sync_does_not_follow_a_source_moved_before_queue_drain`; `sync_base_path_precondition_is_announced_and_typed` and shared SPA API fixtures. |

The legacy-alias regression starts with a one-source project and no adopted
workspace, then stages through `legacy-<project_id>` while sync holds the original
repository lock. It proves staging waits, the original index stays clean and
`project.list` responds during the wait. Sync fast-forwards successfully under
the held lock; after release, staging succeeds and only `work.txt` is staged on
the updated HEAD. The identical test failed before the selector-independent
lock fix (exit 101) and passed afterward (exit 0). All mutating `git.*` verbs
use this same deferred lock boundary; reads do not acquire it. Workspace cache
and changeset semantics are preserved.

The #533 integration is pinned by
`source_move_keeps_sync_locks_and_worker_hold_through_settlement`: counted worker
holds survive the off-app-mutex sync-lock wait, old/new repository locks remain
held until settlement, and a stale-record refusal releases the move's hold and
locks. `a_worker_held_source_syncs_without_releasing_its_location_hold` proves a
queued worker keeps move/removal refused while service sync waits on the Git
lock, then fast-forwards that same source without releasing its location hold.
The existing overlap/error and parked-project return tests cover counted hold
ownership and recovery through the sync timer. Integration gate evidence is
recorded on #530's snapshot 4.

The #600 retry correction extends PS522-4's pinning proof to saved manifests:
the nine `app::tests::workspaces::retry::` regressions pass after the observed
pre-fix failures. They cover unrelated unborn sources admitted through the
real API with sync off, saved move/removal/base drift, off-app-mutex contention,
base advancement after pinning, missing-pin refusal, exclusion of ready
directories, and preservation of the published root/ready files on inaccessible
or unresolvable saved inputs. Detached saved inputs retain their saved base
and use the same canonical common-Git-dir lock; later project edits alone do
not refuse retry. Exact-head red/green and full-gate receipts are on #530.

PS522-4's C2 scope is verified; the other planned #522 rows above still need
the remaining children. Full gate results and the exact reviewed head are
recorded on #530, rather than claiming future end-to-end coverage here.

### #534 (C6) evidence — project Changes, cached scopes and page lifetime

C6 covers original-source Changes and the project page's four faces. It adds no
bridge enforcement or terminal lifecycle control. The test receipts and exact
reviewed head are recorded on #534; the browser harness uses fixture RPCs and
temporary browser profiles, not a paired client or a live bridge.

| ID | C6 control | Regression evidence (#534) |
| --- | --- | --- |
| PS522-3 (cache and subscriptions) | Source records use the device cache scope plus project/source/captured-location directory namespace, independently of equal status/content keys. Source pushes validate cached project membership, refuse moved/removed/foreign source facts and leave legacy project records separate. A subscription delivers only the exact device/project/source/location; mounted source delivery does not depend on background-sync lock ownership. | `namespaces source records by source and captured folder` (`projectChanges.test.js`); `stores source facts under the complete directory address and preserves the legacy namespace`, `writes mounted source facts when this tab does not own the background sync lock`, `rejects moved, removed, cross-project and ungreeted source facts` (`cacheSyncChanges.test.js`); `delivers only matching project, source, location and device facts` (`changeSubscriptions.test.js`). |
| PS522-3 (mutable Git state) | Changed status invalidates held refs/history and an omitted working diff becomes stale without introducing isolated-workspace review calls. Kept source panes and face changes preserve surviving source drafts and selection; a moved location starts a different record/draft namespace. | `invalidates held log and refs when a pushed status key changes`, `marks an omitted working diff stale without fetching a workspace review` (`cacheSyncChanges.test.js`); `keeps project-source commit drafts separate across sources and moved locations` (`gitPane.test.js`); `opens direct source/commit links and reconciles cache feed without remounting` (`projectViewDom.test.js`); `keeps source commit drafts across tabs and faces and commits only the captured source`, `reconciles source rename, addition, removal and movement without losing unrelated drafts` (`browser/projectWorkspaceChanges.test.js`). |
| PS522-3 (draft ownership and recovery) | In-memory commit drafts separate identical IDs on different devices and account epochs. Reset fences old panes' input, pending writes and late clearing; it also retires UI writers and clears already-journaled page-exit text before a new account can replay it. Moved/removed source messages remain under their old location and appear as read-only recovery text, excluding another device/project; reconciliation-flushed drafts appear and restored exact locations resume normal ownership. Recovery also rejects replaced-account readbacks. | `isolates identical checkout IDs on different devices and restores each device's draft`, `leaves no prior-account draft after reset with a pending timer (late input: %s)`, `cannot clear a new account's draft when the old account's composer completes late`, `does not replay a page-exit journal from the previous account after a real application reset` (`gitPaneDrafts.test.js`); `visibly recovers persisted moved and removed source drafts without retargeting them`, `discovers drafts flushed during reconciliation and removes recovered rows when their location returns`, `ignores UI store readbacks from a replaced account` (`projectChangesRecovery.test.js`). |
| PS522-2 (SPA dispatch only) | Git and Sync base calls retain the opened source location and recheck membership/location after queued greeting waits. A captured moved or removed source refuses before sending a mutation; other source drafts remain usable. The bridge lock-wait fence remains C1/C2 evidence above. | `refuses stale %s before it reaches a replacement source` and `rechecks the source and capabilities when a queued greeting dispatches` (`projectChanges.test.js`); `refuses a captured location after move or removal but permits other source drafts` (`projectFilesSupport.test.js`). |
| PS522-6 (SPA compatibility) | Rendering uses cached per-device support before a greeting. Dispatch requires current source-Git/subscription capability; legacy primary Git uses only its legacy project selector and unsupported secondary Git explains the update requirement. Files also removes unsupported source/location fields at dispatch. Plain sources remain visible without Git initialization. | `persists support for a cold cache mount and updates after downgrade`, `never sends new selectors to a legacy bridge, refusing secondary and moved primary` (`projectChanges.test.js`); `subscribes with the captured location only after a current capable greeting` (`changeSubscriptions.test.js`); `removes captured source paths before calling an older source-aware bridge`, `removes both selectors before calling a legacy primary bridge` (`projectFilesSupport.test.js`); cold-cache/old-bridge browser cases and the 390/1280 light/dark cases with two Git sources and a plain folder (`browser/projectWorkspaceChanges.test.js`). |

Browser evidence also verifies exact source/commit links, diff-to-Files
source/path/line, captured-source commit-all parameters and kept chat/console DOM
through face switches. `preserves a commit-only deep link until the default
source resolves` (`projectChangesRecovery.test.js`) and `opens a commit-only
deep link on the default source` (`browser/projectWorkspaceChanges.test.js`)
cover commit links without an explicit source. It establishes DOM lifetime only: #535 owns project
console/source tabs and PS522-5/6 terminal behavior; #536 owns the project-worker
rail/roster. Combined live compatibility and lifecycle acceptance remains #538.
The original implemented checklist's 100/100 score is unchanged; the broader
PS522-6 row stays pending for its remaining terminal owners.


### #535 (C7) evidence — project console and source ownership

C7 completes the SPA portion of PS522-5 and terminal compatibility in PS522-6.
It relies on C3's bridge ownership/lifecycle enforcement recorded above; it adds
no process isolation or terminal engine. Exact-head gate receipts and the four
390/1280 light/dark captures are filed on #535. Worker rail (#536), vocabulary
and documentation acceptance (#537), and integrated live acceptance (#538)
remain separate.

- `consoleModel`, `consoleDom`, `cacheConsole` and `shellParts` cover device/project
  identity, captured-source cache namespaces, cached tabs on older bridges,
  source-qualified create/close and kept console standing on project task pages.
- `projectConsoleAuthority` covers delayed pane loading and real socket connection
  waits after collapse/removal, replacement registration ownership, pending-pane
  identity through connection transitions, cache-driven roster retries and device
  changes during terminal requests. Shared pane input/resize callbacks require
  their captured device and standing pane authority.
- `terminal` exercises cancellation during connection/source-validation/reply and
  reconnect waits, identity-owned detach and retirement of replaced cursor timers.
  `paneDom` and `userPaneCleanup` exercise the production pane's failed/cancelled
  loads, partial setup, rejected attach, and failure after successful attach;
  terminal instances, listeners, touch momentum and QA ownership are released.
  `userTerminalAttachment` keeps channel recovery below the cached view.
- `projectTerminalRpc`, `projectTerminalSupport`, `terminal`,
  `terminalReconnectIntegration` and `terminalFollowAuthority` cover current
  greeting capability, captured source assertions, source/device changes during
  waits and reconnect, and capability downgrade refusal. Legacy scopes retain
  their established wire shapes.
- `cacheSyncChanges` covers source roster pull/push membership, late moved-source
  responses, equal terminal IDs on different devices, plain folders and older
  bridges. Source caches survive ordinary sync eviction.
- `browser/projectWorkspaceTerminal` exercises the bottom Console tray and
  absence of a project Terminal rail action (#630), keyboard expanded state,
  visible and focusable sole-source picking without layout shifts, no shell
  creation on page load, source labels and new-tab source selection, kept active
  pane through Files navigation,
  cached old-bridge rendering, unchanged cached DOM across disconnect/reconnect,
  New terminal focus and Enter activation across unrelated cache writes and roster
  moves, and phone/desktop overflow. `selectStylesLayout`
  includes the source picker under the shared select styling contract.

These are fixture and isolated Chromium tests; no live bridge, paired client,
user browser or original source process was used. The broader integrated
PS522-6 acceptance stays pending for #538.


## #1096 — environment deletion and parked ownership (S2.2)

These controls supplement the Environments Plan §7 identity rows above without
changing source containment. The existing 100/100 score retains its scope;
#1096 records focused regression evidence.

| ID | Control | Evidence |
| --- | --- | --- |
| ENV-S22-PS1 | Environment deletion counts live, archived and parked project registrations, refuses while any belongs to it, and only removes the environment registration after secret revocation and config persistence. A revocation error leaves config bytes and runtime registration untouched. Source files survive. | `environment_delete_refused_while_projects_exist`; `environment_delete_persists_and_preserves_sources`; `environment_delete_revocation_failure_preserves_config`; `parked_home_return_binds_only_exact_project_keys`. |
| ENV-S22-PS2 | A home returning after legacy parked migration binds retained entities by exact project key, even when a sibling sharing that home is restored first. No retained key is canonicalized for an ownership join. | `parked_home_return_binds_only_exact_project_keys`; existing `bind_retained_entities_ignores_sibling_path` (ENV-M02-3). |
| ENV-S22-PS3 | Project deletion retries use only captured owned paths. New or changed files, re-added registration or changed history abandon stale authority on startup; source folders and sibling registrations remain protected. Environment deletion retries after success/restart do not touch files or config. | `project_deletion_journal_failure_restart_and_retry`; `project_deletion_return_trip_abandons_readded_registration`; `project_deletion_return_trip_abandons_changed_history_and_workspace`; `environment_delete_post_success_restart_retry_is_idempotent`. |

The S2.1 join now wires `revoke_environment_secrets_before_delete` to durable
`StoreWriter::secrets_retire_environment`. The schema-27 grant is revoked before
config persistence; injected retirement failure preserves the environment,
config bytes and complete grant record for retry. Schema 27 is inherited from
dev, with no deletion-owned DDL or capability advertisement.


| ID | Control | Evidence |
| --- | --- | --- |
| ENV-S22-R3-1 | Every first attempt/resume reconstructs and waits for recorded-scope sessions before config or cleanup, without retiring same-source siblings. Retirement failure preserves a pending plan and untouched files/history. | `project_deletion_retires_sessions_before_config_and_on_same_process_retry` (config write/checkpoint failures, awaited live sessions, same-process retries, shared-source sibling). |
| ENV-S22-R3-2 | History/phase/exact ref receipts commit atomically without irreversible Git effects; ref release is an idempotent post-commit phase. | `project_deletion_history_checkpoint_rollback_preserves_real_review_pins` (actual pinned RPC review, SQL abort, post-commit release failure, missing-ref retry); store tracker and review-service groups. |
| ENV-S22-R3-3 | In-memory provisional per-project fencing precedes off-lock inventory/hash/SQLite and retry validation; failures retain only durable fences. Startup evidence runs before the shared mutex exists. Unrelated reads/project requests progress. | `project_deletion_inventory_does_not_block_unrelated_requests` uses an injected gate; `project_deletion_config_checkpoint_preserves_lock_markers_until_cleanup` checks memory-only publication and exact marker cleanup; recovery and independent SQL/MCP fence groups. |

**S2.2 scoped score: 100/100.** Approved in review round 7 (#1103), with passing real-RPC regressions for deletion-owned final membership refresh, fail-closed completion and current-config retry. Deletion/recovery (67), environment-secret RPC/scope (3/15), membership/races (2/5), lifecycle (32), configuration (171), workspace (176), archive (14) and API contract (1) groups, library clippy and fmt all exit 0. TDD red/green and command receipts are attached to the validation report on #1096.


| ID | Round-4 control | Evidence |
| --- | --- | --- |
| ENV-S22-R4-1 | Committed pin receipts remain owed through abandonment/tombstones; recovery drains idempotently, persists clearing and collection excludes undrained receipts. A failed drain retains its receipt for next startup. | `project_deletion_return_trip_drains_committed_pin_receipts` uses real review/RPC, actual close/open, old-reader re-registration, ref-lock refusal, abandonment and another restart; `deletion_tombstone_collection_keeps_undrained_pin_receipts`. |
| ENV-S22-R4-2 | Config reservation ends with the synchronous atomic config write. Project-fenced deletion stages leave sibling config and workspace operations available through long cleanup. | `project_deletion_cleanup_allows_sibling_rename_and_workspace_delete` pauses cleanup and exercises real frame rename, workspace delete/create and target refusal; recovery/config-persistence/workspace groups. |
| ENV-S22-R4-3 | Deletion and archive admission use only memory ownership projections; no SQLite lookup under the app mutex; with no deletion active, its guard returns immediately from memory. | `project_deletion_admission_is_sql_free_with_and_without_fences` probes actual authority-query calls under the app lock; archive/refusal and independent-read regressions. |


| ID | Round-5 control | Evidence |
| --- | --- | --- |
| ENV-S22-R5-1 | Admission claims own independent provisional plans until their checked owner publishes its journal or releases after failure; old terminal/abandoned records and sibling publication cannot remove a claim. | `project_deletion_provisional_claim_survives_sibling_publication_after_abandonment`: real startup abandonment, paused preparation, real sibling delete, task/source/owned-path refusals, success and record-failure cleanup. |
| ENV-S22-R5-2 | Unavailable Git repositories never count as drained; known refs and exact deferred snapshot metadata stay owed, including on abandoned/completed tombstones, until opened and drained at startup. No unregistered-source discard. | `project_deletion_unavailable_pin_repository_retains_receipt_until_restart`; `history_pin_preflight_records_unavailable_repository_debt`; collection and returned-ref assertions. |
| ENV-S22-R5-3 | An absent registered source with its checkout already removed still permits project/task deletion; unavailable pins retain a small receipt and protect the completion tombstone from collection. | `project_delete_missing_source_completes_with_owed_pin_receipts`: history removed, completion succeeds, receipt remains, sources return, actual restart drains refs. |


## #1097 — S2.3 environment source MCP tools

The Project-only MCP tools derive the environment from the caller's bound
project and reuse `environment_add_source` / `environment_remove_source`.
They introduce no alternate filesystem or Git path. The implemented checklist
remains **100/100** within its existing scope.

| Control | Evidence |
| --- | --- |
| Tool arguments cannot select a different environment; Coding agents and project workers cannot mutate source membership. | `mcp_project_surface_lists_environment_source_tools`; `project_worker_environment_source_refusals_preserve_configuration` uses valid add/remove inputs, compares config bytes and membership, and proves both succeed for the coordinator; `a_project_agent_adds_folders_to_its_own_environment` ignores foreign scope arguments. |
| Adding a source applies the existing canonical-directory, containment, duplicate and remote validation; refused edits leave the config unchanged. | `project_agent_add_environment_source` delegates to `environment_add_source`; `a_project_agent_adds_folders_to_its_own_environment` compares missing, nested and duplicate path refusals with the underlying operation. |
| Removing a source unlinks its environment reference without deleting files or changing another environment, and retains the last-source refusal. | `a_project_agent_removes_folders_from_its_own_environment` covers sibling projections, persistence, kept files, unknown source and last-source refusals. |

Current source selection is proved by
`a_project_agent_discovers_current_sources_without_workspaces` and
`a_project_agent_discovers_sources_added_after_a_workspace_was_cut`:
`list_project_sources` stays caller-bound and labels environment references
separately from this project's added references. Reading changes no config.

The inventory uses the independent MCP snapshot read lane over one accepted
producer root. `mcp_guardfree_project_sources_complete_with_app_and_both_writer_turns_held`,
`mcp_guardfree_project_sources_enforce_surface_token_and_bound_project` and
`mcp_guardfree_project_sources_follow_source_add_remove_commits` hold the app
mutex and both writer permits, require socket replies within 100 ms, enforce
Project purpose/token/binding scope and verify freshly committed environment
and project-only additions/removals without manual publication.


| ID | S2.1/S2.2 join control | Evidence |
| --- | --- | --- |
| ENV-S22-JOIN-1 | The real environment-delete RPC commits grant retirement before config removal; writer failure rolls back grants and preserves config/registration for retry. | `environment_delete_rpc_retires_environment_secret_grant`; `environment_delete_rpc_retire_failure_preserves_config_and_grants_for_retry`; environment-secret group. |
| ENV-S22-JOIN-2 | The short off-lock project config stage preserves S2.1 membership fencing/projection; deleted projects lose environment membership before long cleanup, siblings remain current and newer writes cannot be overwritten by final cleanup. | `project_delete_reconciles_environment_secret_membership`; existing secret-membership config-failure/race tests; deletion cleanup concurrency regression. |


| ID | Round-6 control | Evidence |
| --- | --- | --- |
| ENV-S22-R6-1 | Final deletion reconciliation refreshes membership/device projections off-lock, rejects superseded config revisions inside the writer transaction, and clears fences only for current successful results. Projection failure refuses success; completion-tombstone retry repairs metadata without replaying owned cleanup. | `project_deletion_post_config_membership_failure_recovers_in_own_reconciliation` (real RPC, post-rename SQL abort, injected pause, recovery and newer sibling archive); `project_deletion_final_membership_failure_refuses_success_and_completed_retry_repairs_it` (persistent failure, fail-closed access and same-delete repair). |


## #1100 — environment deletion settings (S2.5)

| Control | Evidence |
| --- | --- |
| Environment deletion is hidden without `environments.delete`; the current greeting is rechecked before sending. The confirmation states source folders are kept and all names are escaped by the shared modal. | `environmentsSettingsDom.test.js`; `environmentSupportWiring.test.js`; existing confirmation escaping tests. |
| A bridge refusal is shown verbatim. Retry/reopen preserves the local operation ID and exact environment selector, accepts `{}` for an already-absent environment, and removes only that environment at the successful reply. | `environmentsSettingsDom.test.js`: environment deletion/repaint/retry regression. |
| Project deletion preserves sibling list entries and source ownership; its task-mode/identity are frozen across retries. The SPA adds no filesystem cleanup authority. | `projectSettings.test.js`: completed retry, sibling cache retention and no-tasks-mode reopening. |

**S2.5 scoped score: 100/100.** Source cleanup and secret revocation continue
to use the existing S2.2 bridge implementation and evidence.
