# Dynamic model catalog security checklist (#2059, #2073)

This review covers the device snapshot, selection validation and wire
projection. Live discovery, authentication and launch belong to the adapter
reviews.

| Control | Score | Evidence |
|---|---:|---|
| Publication accepts typed model and display metadata. Settings, token values, credential records and request headers have no fields in the snapshot. Discovery errors carry fixed codes. Adapters must extract only provider/model identity, names and typed observations from their sources. | 20/20 | `dynamic_catalog_exports_only_typed_metadata` plants synthetic values on the offer, provider, model and error. The serialized snapshot matches the public fixture exactly. |
| Each of the two harness offers is limited to 512 KiB of serialized UTF-8 JSON. Publication measures the sanitized offer, including JSON escapes, and stops at the first write that exceeds the budget. Oversized offers carry a fixed discovery error and an empty provider list. Provider and effort IDs are limited to 64 bytes, exact model IDs to 512 bytes, labels to 128 bytes, and context windows to one billion tokens. Invalid, duplicate and mismatched rows contribute only a count, including models under dropped provider rows. Unsafe labels fall back to a validated ID clipped at a UTF-8 character boundary. | 20/20 | `dynamic_catalog_bounds_metadata_and_drops_mismatched_or_duplicate_rows`, `dynamic_catalog_budget_counts_escaped_utf8_and_stops_at_the_limit`, `dynamic_catalog_fallback_label_ends_at_a_utf8_boundary`, and `dynamic_catalog_projects_all_401_models_and_a_second_provider`. |
| The published snapshot is immutable and per device. Observations replace only their own harness. RPC, HTTPS and MCP use the held data. Invalidation carries only the existing event type. Identical observations do not invalidate. | 20/20 | `dynamic_catalog_uses_the_existing_push_and_harness_projection`, `mounted_models_resource_honors_only_the_explicit_dynamic_catalog_accept_value`, `mcp_harness_catalogue_reports_the_partial_offer`, and `dynamic_catalog_keeps_selection_exact_as_each_harness_updates`. |
| Selection preserves the entire exact provider/model pair with no normalization. IDs travel as an argument or JSON value in adapter calls. A catalog overflow returns a distinct error and leaves the other harness selectable. A ready partial offer leaves absent saved choices unresolved, and the next complete ready offer can establish a removal. Unavailable discovery, sign-out and unoffered efforts return explicit errors. Static ID validation remains scoped to static harnesses. The role, default and sub-agent wire boundaries preserve exact IDs. | 20/20 | `dynamic_catalog_keeps_the_full_model_suffix_and_bounds_ids`, `dynamic_catalog_overflow_replaces_one_offer_until_discovery_recovers`, `dynamic_catalog_overflow_round_trips_as_a_discovery_error`, `dynamic_catalog_partial_offer_keeps_saved_choices_unresolved_until_a_complete_read`, `settings_wire_preserves_dynamic_role_and_default_selections`, and `subagent_arguments_preserve_a_dynamic_selection_across_the_mcp_boundary`. |
| Both greetings withhold the capability. Old requests preserve their shape. The new identities are catalog-only and have no launch path. Legacy Pi keeps its identity and startup. | 20/20 | `dynamic_catalog_has_an_additive_wire_shape_and_a_reserved_capability`, `dynamic_catalog_is_an_explicit_models_list_opt_in`, `models_list_serves_the_catalog_and_effort_levels`, and `pi_specs_use_the_configured_store_state_root`. |

**Total 100/100.**

## Baseline tool IDs (#2073)

Run the installed Pi 1.4.0 and OpenCode 2.6.7 binaries in an empty working
directory with separate temporary homes and a cleared environment. Supply the
test with newline-delimited `provider/model` IDs in `pi.ids` and `opencode.ids`
under `BUILD_MODEL_ID_CORPORA`.

- For Pi, use `--mode rpc --no-session --no-mcp --no-extensions -e <extension>`.
  The extension's `session_start` handler reads `ctx.modelRegistry.getAll()`,
  formats each row as `${provider}/${id}`, and writes only those lines to
  `pi.ids`. Keep stdin open until the file is written.
- For OpenCode, set `OPENCODE_DISABLE_AUTOUPDATE=true` and capture
  `models --standalone` from the actual binary in `opencode.ids`.

From `bridge/` run the ignored
`dynamic_catalog_preserves_the_installed_tool_corpora` test under the applicable
Cargo gate with `-- --ignored --nocapture`. It checks publication and exact
selection for each captured ID and a zero drop count for each offer.

## Picker and transport consumption (#2060)

| Control | Score | Evidence |
|---|---:|---|
| Dynamic reads require advertised support. The HTTPS browser and desktop map only the typed model-list option to the fixed Accept header. Legacy requests keep their default header and GET stays bodyless. Arbitrary headers and unsupported Openings are refused. | 25/25 | `httpBrowserEndpoint.test.js`, `desktop/test/bridge-http.test.mjs` |
| Only sanitized offer fields enter model controls. Model IDs preserve their exact provider and suffix. Labels and IDs are escaped as markup. Search and recently chosen IDs remain local to the browser. | 25/25 | `dynamicModelFixture.js`, `dynamicModelPicker.test.js` |
| The last authorized offer paints from cache. Failed refreshes mark it stale, downgrade hides it, and a reconnect can restore it. Current greeting admission covers explicit selections and retained project creation. | 25/25 | `modelCatalogAuthority.test.js`, `deviceContexts.test.js`, `dynamicModelSurfaces.test.js` |
| A missing choice remains explicit. Partial offers, signed-out providers and overflow have separate messages. Exact matches keep their own efforts. Terminal Pi keeps its stored identity. | 25/25 | `dynamicModelPicker.test.js`, `dynamicModelSurfaces.test.js`, `agentChoice.test.js` |

**Total 100/100.**
