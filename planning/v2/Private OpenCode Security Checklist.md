# Private OpenCode transport security checklist (#2061)

| Control | Score | Evidence |
| --- | --- | --- |
| Loopback authentication uses a fresh random password passed in the environment. The startup line is bounded and parsed as a loopback socket address. The transport refuses a server that answers an anonymous request. Requests use one fixed origin and disable proxies and redirects. OpenCode diagnostics and raw output are discarded. | 20/20 | `startup_accepts_only_a_stdio_loopback_address`, `startup_rejects_a_fifo_without_waiting_for_a_writer`, `late_validation_cannot_spawn_a_supervisor` and `live_permission_and_scoped_mcp_round_trip`. |
| Authority is specific to the existing Build owner, channel, surface and protected Unix socket. OpenCode receives no Build MCP token. An owned session ID is required on every forwarded tool call, and startup refuses configured servers with a conflicting namespace. | 20/20 | `forwards_only_the_owned_call_to_the_same_mcp_child`, `detects_names_that_collide_after_normalization`, `live_permission_and_scoped_mcp_round_trip` and `live_refuses_a_disabled_configured_build_mcp`. |
| Native deny rules run first. Build uses a one-time reply on the exact session endpoint. Permission polling is scoped to owned sessions, reports unexpected forms separately and stops on interrupt. | 20/20 | `live_permission_and_scoped_mcp_round_trip` exercises the default ask, owned read, pending ordinary session and explicit project denial. |
| Server and MCP lifetimes follow their Build owner. Startup failure and close drop the lease. On Linux the supervisor reaps descendants even if they changed process group. The Build MCP child has its own parent-death signal. | 20/20 | `shutdown_after_repeated_failed_health_checks_keeps_exit_status`, `an_expired_readiness_budget_closes_the_lease`, `live_bridge_death_before_gate_release`, `live_delayed_gate_release_starts_one_server`, `live_abrupt_owner_death_closes_server_and_mcp` and `live_four_servers_share_storage_with_ordinary_opencode`. |
| The private catalog passes only validated display metadata, IDs and variants. Empty, timed-out and failed discovery remain distinct. A missing saved ID remains unresolved during provider discovery. An initial snapshot is withheld from public clients. | 20/20 | `catalog_admits_only_display_metadata_and_keeps_absent_models_unresolved`, `discovery_distinguishes_settled_empty_failed_and_unsettled` and `live_slow_catalog_preserves_saved_id_across_refresh`. |

**Total 100/100 for the private Linux slice.**

Run the real-binary fixtures from `bridge/` with `BUILD_TEST_OPENCODE` set to
the native 2.6.7 executable and `BUILD_TEST_BRIDGE_BIN` set to the compiled
bridge from this checkout. Use the documented Cargo gate.

```text
cargo test --lib harness::opencode
cargo test --lib harness::opencode -- --ignored --nocapture --test-threads=1
```

The fixtures create temporary homes, start only loopback fake providers and
use a synthetic Build socket. Sharing session storage is exercised in these
homes. The signed-in provider checks belong to #2064 and #2069.
