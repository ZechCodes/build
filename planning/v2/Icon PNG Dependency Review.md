# Icon PNG dependency review (#950)

Reviewed 2027-01-01 against `base/509-on-dev` at `34e9b45ea`. The bridge needs
to decode uploaded pixels independently and emit a fresh PNG without copying
the sender's metadata. The browser converts its accepted file formats to PNG
first. A single codec keeps JPEG and WebP decoders out of this bridge input.

| Locked addition | Published | License offered | Role |
| --- | --- | --- | --- |
| [png 0.18.1](https://crates.io/crates/png/0.18.1) | 2026-02-14 | MIT or Apache-2.0 | Exact direct dependency, static image decoding and encoding |
| [fdeflate 0.3.7](https://crates.io/crates/fdeflate/0.3.7) | 2024-12-06 | MIT or Apache-2.0 | DEFLATE for PNG |
| [miniz_oxide 0.8.9](https://crates.io/crates/miniz_oxide/0.8.9) | 2025-06-09 | MIT, Zlib or Apache-2.0 | PNG's 0.8 release line coexists with the existing 0.9.1 in flate2 |

The three checksums are in `bridge/Cargo.lock`. Existing versions and checksums
are unchanged. Each of these three crates forbids unsafe code at its Rust crate
root and ships without a build script. No optional png flags were enabled.
The bridge image includes their MIT notices and the emoji data license in
`/usr/share/doc/build-bridge/licenses/` from `bridge/licenses/`. The [emoji
data review](../../fixtures/icons/README.md) covers the Unicode inputs.

The input is untrusted. Limit both base64 length and decoded bytes before
opening a decoder. Check the header dimensions before reading pixels. Ignore
text and ICC profiles, reject animation, enforce decoder and pixel limits and
require a complete frame through the end of the image. Store only the output
of a new encoder. An invalid upload leaves the old choice in place. Test
cases live in `bridge/src/app/tests/icons.rs`. Recheck the limits, package
sources, lockfile and license copies with each upgrade.
