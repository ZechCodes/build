// Both ends must recognize exactly the same sequences, with no separate components.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = name => readFileSync(new URL("../" + name, import.meta.url), "utf8");
const rows = JSON.parse(read("spa/src/core/emojiCatalog.json"));
const keys = rows.map(([emoji]) => emoji);
assert.equal(keys.length, 3944);
assert.equal(new Set(keys).size, keys.length);
assert.equal(keys.join("\n") + "\n", read("fixtures/icons/emoji.txt"));
for (const example of ["🇨🇦", "👩🏾‍💻", "🧑‍🧑‍🧒", "1️⃣", "❤️", "🏳️‍🌈"]) assert(keys.includes(example), example);
for (const rejected of ["🇨", "🏻", "1", "🪐😀", " "]) assert(!keys.includes(rejected));
assert.match(new Map(rows).get("🦊"), /animal/);
assert.match(read("spa/public/UNICODE-LICENSE.txt"), /UNICODE LICENSE V3/);
