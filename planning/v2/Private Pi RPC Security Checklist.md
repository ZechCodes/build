# Private Pi RPC transport security checklist (#2066)

| Control | Score | Evidence |
| --- | --- | --- |
| Require a native Pi executable or a verified npm entry with an absolute native Node runtime and a stable supported Pi version. Probe the version in a temporary home with a cleared environment. Check required RPC features before exposing the private carrier. Bound records, writes, outstanding calls and queued events. Native error text is discarded. | 20/20 | `rejects_a_wrapper_before_execution`, `lf_framing_keeps_unicode_separators_and_refuses_truncated_or_large_records`, `out_of_order_responses_are_matched_by_id_and_events_stay_ordered`, and both native releases. |
| Use a private launch extension and socket. Require the scoped Build proxy and direct tools under the `build` name. Refuse inactive Build tools, disabled native MCP or conflicting registrations. Preserve startup events in the bounded queue. Keep user and project MCP files intact and leave trust decisions to Pi. | 20/20 | Native round trip, override, disabled, inactive-tools and early-confirmation cases. The fixture compares both MCP files byte for byte. A separate enabled MCP handshake remains pending through the scoped Build turn, and the fixture records RPC input to detect any unexpected status command. |
| Keep the conversation owner, token and narrowed surface on the Build side. Admit the proxy by executable and ancestry. The scoped child uses the existing per-action daemon validation. | 20/20 | The native provider sees the coding inventory for a project worker. The fake daemon receives precisely the fixture owner and token on the forwarded tool call. A Pi extension checks that the token is absent from its environment. |
| Release the pipe lease on startup failure, normal stop and bridge death. The supervisor reaps detached descendants and removes its launch assets. The scoped server has a parent-death signal. | 20/20 | Failed-start, normal shutdown and bridge SIGKILL cases on both releases. The crash check waits for the process tree and launch directory to disappear. |
| Project only shared catalog fields, including safe auth status, exact IDs and per-model thinking. Check levels before switching and confirm applied effort. Leave global model and thinking defaults intact. Only sanitized observations reach the picker. | 20/20 | `private_catalog_preserves_exact_ids_and_model_specific_thinking`, the native settings comparison and the existing dynamic catalog admission test. |

**Total 100/100 for the private Linux transport.**

Run the Rust tests under the documented Cargo gate. For the native fixture,
set `BUILD_TEST_PI` to a native executable and run in a loopback-only network
namespace. Repeat for Pi 1.4.0 and 1.12.0. The fixture re-executes itself in
fresh temporary homes with a synthetic provider and daemon socket.

```text
cargo test --locked --lib harness::pi_rpc
cargo test --locked --test pi_rpc
cargo test --locked --test pi_rpc -- --ignored --nocapture --test-threads=1
```

## Private sessions and chat (#2067)

| Control | Score | Evidence |
| --- | --- | --- |
| Keep the private fixture route confined to isolated testing builds. Preserve the `pi` wire ID, terminal and separate transcript tree. | 20/20 | `native_pi_exercises_build_sessions_in_isolation`, public catalog and saved-provider tests. |
| Verify the exact private file, native ID, owner, conversation, thread and checkout before prompt admission. Refuse missing, mismatched or linked records. Hold the process lease through teardown. | 20/20 | Identity unit tests and native idle/completed restart and refusal controls. |
| Fence each Build operation before dispatch. A queued receipt alone never proves consumption. After a crash, a missing receipt leaves an explicit uncertain outcome. Keep Stop and extension declines responsive while normal replies are pending. | 20/20 | Worker operation-journal and queued/handled tests, pending-reply Stop fixture, native held-stream and early-confirmation cases. |
| Preserve scoped MCP and Pi's project trust rules. Decline unexpected dialogs without persistent grants, expose safe fixed guidance, and keep raw diagnostics and native tool arguments out of projected errors and summaries. | 20/20 | Project, workspace and child scope controls, untrusted extension fixture, and dialog, tool and error projection tests. |
| Confirm model and thinking at idle, retain the exact choice after a provider refusal, and surface auth, usage reset and model rejection without substituting another model. | 20/20 | Native model switch and synthetic provider responses, provider classification tests and Chromium picker coverage. |

**Total 100/100 for the private Linux test route.**

Run the Rust gates as documented in `AGENTS.md`. For the complete local path
through Build, set `BUILD_TEST_PI` to an absolute native executable and run
the following in a loopback-only network namespace, once for each supported
fixture version. The test sets the private opt-in and creates its own home,
bridge state, provider, project and workspace.

```text
cargo test --locked --test pi_rpc_sessions native_pi_exercises_build_sessions_in_isolation -- --ignored --nocapture
```


## Installed Linux production and dev (#2141, #2070, #984)

| Control | Score | Evidence |
| --- | --- | --- |
| Resolve files off the bridge thread. Never execute a shell launcher or manager shim. Require stable Pi 1.x from 1.4.0. Missing or disabled installations have no row. Failed qualification has a typed error and no creation authority. | 20/20 | `service_paths_find_the_native_file_without_invoking_package_wrappers`, `a_slow_probe_never_holds_the_catalog_or_grants_creation`, `dev_pi_setting_offers_pi_and_off_withdraws_it`. |
| Check npm package name, version, declared bin, runtime and Node engine. Bound metadata reads and version probes. Recheck file identities before using the same absolute Node and entry for catalog, auth and sessions. Clear Node injection options. | 20/20 | `rejects_an_unqualified_package_or_node`, `resolves_npm_and_mise_links_and_rechecks_pinned_files`, `bypasses_only_known_installer_layouts`. |
| Keep the Build token in the scoped child. Check the connecting Build proxy executable and its grandparent for both launch modes. Preserve termination of detached descendants. | 20/20 | `production_npm_pi_uses_node_and_resumes_chat` checks the actual session runtime and MCP call before and after restart. `native_pi_rpc_scopes_tools_and_reaps_the_process_tree` covers the crash path. |
| Require authenticated Coding or Project sessions and device admission. Validate exact models and efforts before mutating either roster. Leave Router and the isolated Dev fixture restricted. | 20/20 | `creation_tools_follow_independent_device_opt_ins`, the MCP negative matrix, fixture home refusal and production creation through MCP. |
| Retain the saved identity when disabled. Support independent service overrides, Stop and resume with an exact model and history. | 20/20 | `production_discovers_pi_and_resumes_chat`, `production_unit_keeps_auto_discovery_and_explicit_overrides`, `release_install_preserves_harness_overrides` and the buildctl same-SHA tests. |

**Total 100/100 for Linux production and dev.**

Run the ignored `pi_rpc_sessions` tests serially inside a loopback-only
network namespace. For #984 use native Pi 1.10.0 and a separate npm
`@earendil-works/pi-coding-agent@1.10.0` prefix with `bin/pi` and `bin/node`.
Set `BUILD_TEST_PI` to the native file and `BUILD_TEST_PI_NODE_PREFIX` to the
prefix. Production-channel cases use fresh temporary homes and the local
fixture provider. Never supply a signed-in home.

## macOS production and dev (#985)

On 1 January 2027 the user accepted the Mac account as the trust boundary.
Build does not keep programs running as the same user out. The proxy checks
below help prevent one conversation from using another conversation's tools.

| Control | Score | Evidence |
| --- | --- | --- |
| Recognize native thin and universal Mach-O executables. Find both Homebrew prefixes, npm and the project installer without running wrappers. Recheck the selected runtime and package. | 20/20 | `validates_the_native_slice_inside_each_universal_format`, `launchd_fallback_covers_both_homebrew_prefixes`, `bypasses_only_known_installer_layouts` and the npm identity tests. |
| Create a distinct 0700 directory and 0600 socket per launch. Require the same effective UID via `getpeereid`. Check the socket identity, executable files and the proxy → Pi or Node → supervisor chain before attaching a scoped process. | 20/20 | `launch_socket_is_private_and_unique_to_each_session`, `authenticates_only_the_live_launch_chain_and_bound_socket` and `rejects_closed_peer_and_missing_metadata`. |
| Keep owner, narrowed tool surface and token in the scoped server. Verify direct tool exposure and reject conflicting MCP configuration. | 20/20 | `native_pi_rpc_scopes_tools_and_reaps_the_process_tree` uses a synthetic daemon and loopback provider. |
| End the agent group, observed descendants and scoped MCP server on lease loss. Remove the launch files and socket. Check process identity before signalling a descendant. | 20/20 | The bridge and agent SIGKILL cases, `parent_watch_stops_blocked_mcp_after_bridge_kill`, `changed_start_time_leaves_process_alone` and `closed_lease_with_unread_input_stops_child_in_another_group`. |
| Discover and run native and npm Pi in fresh homes. Verify the model change, stop and exact session resume after bridge restart. | 20/20 | `production_discovers_pi_and_resumes_chat` and `production_npm_pi_uses_node_and_resumes_chat` with Pi 1.10.0. |

**Total 100/100 for the agreed Mac controls.** As with Claude Code and Codex,
a detached child that lost its parent before the supervisor saw it can
survive. Linux retains its stronger child subreaper.

Use a short private `TMPDIR` under `/private/tmp` for the ignored tests.
Set `BUILD_TEST_PI`, `BUILD_TEST_PI_NODE_PREFIX` and `BUILD_TEST_BRIDGE_BIN`
to disposable test copies. Run the live fixtures serially.
