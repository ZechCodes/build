# Private Pi RPC transport security checklist (#2066)

| Control | Score | Evidence |
| --- | --- | --- |
| Require an absolute native ELF and a stable supported Pi version. Probe the version in a temporary home with a cleared environment. Check required RPC features before exposing the private carrier. Bound records, writes, outstanding calls and queued events. Native error text is discarded. | 20/20 | `rejects_a_wrapper_before_execution`, `lf_framing_keeps_unicode_separators_and_refuses_truncated_or_large_records`, `out_of_order_responses_are_matched_by_id_and_events_stay_ordered`, and both native releases. |
| Use a private launch extension and socket. Require the scoped Build proxy and direct tools under the `build` name. Refuse inactive Build tools, disabled native MCP or conflicting registrations. Preserve startup events in the bounded queue. Keep user and project MCP files intact and leave trust decisions to Pi. | 20/20 | Native round trip, override, disabled, inactive-tools and early-confirmation cases. The fixture compares both MCP files byte for byte. A separate enabled MCP handshake remains pending through the scoped Build turn, and the fixture records RPC input to detect any unexpected status command. |
| Keep the conversation owner, token and narrowed surface on the Build side. Admit the proxy by executable and ancestry. The scoped child uses the existing per-action daemon validation. | 20/20 | The native provider sees the coding inventory for a project worker. The fake daemon receives precisely the fixture owner and token on the forwarded tool call. A Pi extension checks that the token is absent from its environment. |
| Release the pipe lease on startup failure, normal stop and bridge death. The supervisor reaps detached descendants and removes its launch assets. The scoped server has a parent-death signal. | 20/20 | Failed-start, normal shutdown and bridge SIGKILL cases on both releases. The crash check waits for the process tree and launch directory to disappear. |
| Project only shared catalog fields, including safe auth status, exact IDs and per-model thinking. Check levels before switching and confirm applied effort. Leave global model and thinking defaults intact. The Pi RPC carrier stays private. | 20/20 | `private_catalog_preserves_exact_ids_and_model_specific_thinking`, the native settings comparison and the existing dynamic catalog admission test. |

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
| Keep Pi RPC confined to isolated testing builds. Preserve the `pi` wire ID, terminal and separate transcript tree. | 20/20 | `native_pi_exercises_build_sessions_in_isolation`, public catalog and saved-provider tests. |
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


## Installed Linux dev enablement (#2141, #2070)

| Control | Score | Evidence |
| --- | --- | --- |
| Load only the explicit dev `pi.toml` selection. Reject invalid binaries, keep it hidden without the setting, and keep production closed. | 20/20 | buildctl configuration and service tests and `dev_pi_setting_offers_pi_and_removal_withdraws_it`. |
| Preserve the testing feature, offline flag and temporary home and state boundary. Confine the fixture schema to the scoped Pi server. | 20/20 | Native external-home refusal and `private_pi_rpc_changes_only_the_agent_creation_harness_choices`. |
| Negotiate independently for authenticated Project and Coding sessions, including before catalog discovery finishes. Leave Router and legacy discovery unchanged. | 20/20 | `creation_tools_follow_independent_device_opt_ins` and the MCP negotiation tests. |
| Check current device eligibility and the exact model and effort before either tool mutates a roster. Refuse stale and cross-harness requests. | 20/20 | The two-tool MCP matrix checks time-of-call disable and invalid effort with unchanged persisted state. |
| Keep the legacy wire offer and Pi TUI identity. Preserve exact model IDs in enabled settings, roles and dispatch. | 20/20 | Native enabled and disabled bridge checks, shared API fixtures, role admission and Chromium picker tests. |

**Total 100/100 for the Linux dev route.**
