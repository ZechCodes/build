# Icon emoji data review

The bridge's allowlist and the app's lazy picker catalog are generated from
[Unicode Emoji 17.0](https://unicode.org/Public/17.0.0/emoji/emoji-test.txt)
and [CLDR 48 English annotations](https://raw.githubusercontent.com/unicode-org/cldr-json/48.0.0/cldr-json/cldr-annotations-full/annotations/en/annotations.json).
Both are Unicode, Inc. data under [Unicode-3.0](../../spa/public/UNICODE-LICENSE.txt).
Ship that notice with the app and bridge. There is no picker package, font,
remote request at runtime or executable third-party code. The app treats the
labels as text. Only fully qualified sequences are selectable, excluding
isolated modifiers. The bridge compares the entire UTF-8 string with one
entry. No runtime regular expression or platform Unicode version determines
which sequences are allowed. Rendering still depends on OS font support.

To reproduce, save the two linked files locally and run
`node scripts/generate-icon-emoji.mjs emoji-test.txt annotations.json` from
the repository root, then `node scripts/check-icon-emoji.mjs`. A Unicode
upgrade needs a fresh license and input review, updated checksums and a
coordinated change to the two lists.
