# Project and agent icon security checklist (#950)

Each check is worth 10 points. Verify all ten before release.

| Check | Evidence |
| --- | --- |
| Limit local sources to PNG, JPEG and WebP. Check content, 10 MiB and 25 MP before decoding, then check decoded size. | `spa/test/iconImage.test.js` |
| Crop and rasterize locally. Send only a square PNG, without paths, names or arbitrary URLs. | `spa/test/browser/iconPicker.test.js` |
| Require authenticated app access on both carriers, write permission on mutations and an existing non-archived project with the right agent. | `bridge/src/api/v1/icons.rs`, `bridge/src/app/tests/icons.rs` |
| Check encoded and decoded size before parsing. Accept at most 96 KiB and exactly 128 × 128 pixels. | `bridge/src/app/icons/image.rs` |
| Bound decoder allocations, require a complete static raster and re-encode only pixels. On failure preserve the previous choice. | `bridge/src/app/tests/icons.rs` |
| Accept exactly one reviewed sequence. Escape markup, keep search local and never load emoji artwork from a network. | `scripts/check-icon-emoji.mjs`, `fixtures/icons/README.md` |
| Use the owner's stable device, project and optional agent IDs. Read an image only for its current revision. | `bridge/src/store/icons.rs`, `spa/test/identityIcons.test.js` |
| Replace bytes atomically and delete them on reset to default or permanent removal. Retain choices on provider reset. | `bridge/src/store/schema.rs`, `bridge/src/app/tests/icons.rs` |
| Keep image bodies out of list responses, events, activity, logs and task history. | `bridge/src/api/v1/icons.rs`, `bridge/src/app/icons.rs` |
| Protect cache writes against superseded sessions and stale reads. Retire object URLs and render the owner's default on a failed read. | `spa/test/identityIcons.test.js`, `spa/test/browser/identityIcons.test.js` |

See the [codec review](Icon%20PNG%20Dependency%20Review.md) for dependencies
and the [data review](../../fixtures/icons/README.md) for Unicode licenses.
