# Dynamic model catalog security checklist (#2059)

This review covers the device snapshot, selection validation and wire
projection. Live discovery, authentication and launch belong to the adapter
reviews.

| Control | Score | Evidence |
|---|---:|---|
| Publication accepts typed model and display metadata. Settings, token values, credential records and request headers have no fields in the snapshot. Discovery errors carry fixed codes. Adapters must extract only provider/model identity, names and typed observations from their sources. | 20/20 | `dynamic_catalog_exports_only_typed_metadata` plants synthetic values on the offer, provider, model and error. The serialized snapshot matches the public fixture exactly. |
| Two harness identities bound the number of offers. Publication examines up to 32 provider rows and accepts up to 256 models per harness and 16 effort IDs per model. Provider and effort IDs are limited to 64 bytes, exact model IDs to 512 bytes, labels to 128 bytes, and context windows to one billion tokens. Duplicate and mismatched IDs are dropped. Unsafe labels fall back to a bounded validated ID. | 20/20 | `dynamic_catalog_caps_rows_and_fields_and_drops_mismatched_ids` and `dynamic_catalog_keeps_the_full_model_suffix_and_bounds_ids`. |
| The published snapshot is immutable and per device. Observations replace only their own harness. RPC, HTTPS and MCP use the held data. Invalidation carries only the existing event type. Identical observations do not invalidate. | 20/20 | `dynamic_catalog_uses_the_existing_push_and_harness_projection`, `mounted_models_resource_honors_only_the_explicit_dynamic_catalog_accept_value` and the retained-snapshot check in `dynamic_catalog_distinguishes_missing_choices_from_effort_and_provider_state`. |
| Selection preserves the entire exact provider/model pair. Unknown or removed models, unavailable discovery, sign-out and unoffered efforts return explicit errors. Static ID validation remains scoped to static harnesses. The role, default and sub-agent wire boundaries preserve exact IDs. | 20/20 | Dynamic validation and ID tests, `settings_wire_preserves_dynamic_role_and_default_selections`, and `subagent_arguments_preserve_a_dynamic_selection_across_the_mcp_boundary`. |
| Both greetings withhold the capability. Old requests preserve their shape. The new identities are catalog-only and have no launch path. Legacy Pi keeps its identity and startup. | 20/20 | `dynamic_catalog_has_an_additive_wire_shape_and_a_reserved_capability`, `dynamic_catalog_is_an_explicit_models_list_opt_in`, `models_list_serves_the_catalog_and_effort_levels`, and `pi_specs_use_the_configured_store_state_root`. |

**Total 100/100.**
