// Source, permissions and reproduction steps in fixtures/icons/README.md.
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";

function checked(path, sha) {
  const data = readFileSync(path);
  assert.equal(createHash("sha256").update(data).digest("hex"), sha, path);
  return data.toString("utf8");
}

const tests = checked(process.argv[2], "1d8a944f88d7952f7ef7c5167fef3c67995bcae24543949710231b03a201acda");
const english = checked(process.argv[3], "f22083cb86dffb63a643d5bacb5d9899f82d2fa5d388ad4f3aed72184acef505");
const { annotations } = JSON.parse(english).annotations;
const rows = [];
let group;
for (const line of tests.split("\n")) {
  if (line.startsWith("# group: ")) group = line.slice(9).toLowerCase();
  const match = /; fully-qualified +# (\S+) E[\d.]+ (.+)/u.exec(line);
  if (!match) continue;
  const [, emoji, name] = match;
  const base = emoji.replace(/[\uFE0F\p{Emoji_Modifier}]/gu, "");
  const keywords = annotations[base]?.default || [];
  const hints = [...new Set([group, ...keywords])].filter(word => !name.includes(word));
  rows.push([emoji, [name, ...hints].join(" | ")]);
}
writeFileSync("fixtures/icons/emoji.txt", rows.map(([emoji]) => emoji).join("\n") + "\n");
writeFileSync("spa/src/core/emojiCatalog.json", "[\n" + rows.map(row => JSON.stringify(row)).join(",\n") + "\n]\n");
