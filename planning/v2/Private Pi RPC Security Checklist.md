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
