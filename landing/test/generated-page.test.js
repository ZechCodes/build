import { before, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const project = new URL("../", import.meta.url);
const landing = new URL("../skriftapp/buildapp/landing/", project);
let html;

before(() => {
  execFileSync("npm", ["run", "build"], { cwd: project });
  html = readFileSync(new URL("generated/index.html", landing), "utf8");
}, { timeout: 300_000 });

it("ships one self-contained page with the server slots and same-origin assets", () => {
  assert.match(html, /^<!doctype html>/i);
  assert.doesNotMatch(html, /<script(?![^>]* src=)|<style\b/);
  assert.deepEqual(new Set(html.match(/{{\w+}}/g)), new Set(["{{activity_section}}", "{{repository_url}}"]));
  for (const [, path] of html.matchAll(/(?:src|srcset|href|data-phone-film|data-film)="\/landing\/([^"?#]+)/g)) {
    assert.ok(existsSync(new URL(path, landing)), path);
  }
  assert.ok(html.includes('href="/docs"'));
  assert.ok(html.includes('href="{{repository_url}}"'));
});

it("draws the GitHub arrow in the link colour without a fallback glyph", () => {
  const header = html.match(/<header\b[^>]*>(.*?)<\/header>/s)[1];
  const link = header.match(/<a href="{{repository_url}}"[^>]*>(.*?)<\/a>/s)[1];
  const visible = link.replace(/<span class="sr-only"[^>]*>.*?<\/span>/s, "");
  assert.doesNotMatch(visible, /[\p{Emoji}--[\d#*]]/v);
  assert.match(visible, /GitHub\s*<svg\b[^>]*aria-hidden="true"[^>]*stroke="currentColor"/);
  assert.equal(link.replace(/<[^>]+>/g, ""), "GitHub ↗");
});

it("shares the same 1200 by 630 walking image on Open Graph and Twitter", () => {
  const path = "assets/build-anywhere.png";
  const url = `https://getbuild.ing/landing/${path}`;
  assert.ok(html.includes(`property="og:image" content="${url}"`));
  assert.ok(html.includes(`name="twitter:image" content="${url}"`));
  const png = readFileSync(new URL(path, landing));
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.readUInt32BE(16), 1200);
  assert.equal(png.readUInt32BE(20), 630);
  assert.ok(png.length < 300_000);
});

it("shows a responsive still before opting into silent playback", () => {
  const video = html.match(/<video\b[^>]*>/)?.[0];
  assert.ok(video, "the day's film");
  for (const attribute of ["muted", "playsinline", "loop", 'preload="none"']) assert.ok(video.includes(attribute));
  assert.doesNotMatch(video, / src=|autoplay/);
  assert.match(html, /<picture[^>]*>.*?fetchpriority="high"/s);
  assert.doesNotMatch(html, /<canvas|hero-boot|film-boot|data-stage|data-hero-field/);
});

it("pairs each supported agent with its app mark", () => {
  const tools = html.match(/<ul[^>]*aria-label="Supported coding agents"[^>]*>(.*?)<\/ul>/s)?.[1];
  assert.ok(tools, "supported coding agents");
  const items = [...tools.matchAll(/<li\b[^>]*>(.*?)<\/li>/gs)].map(match => match[1]);
  const marks = { "Claude Code": "claude", Codex: "codex", Pi: "pi", OpenCode: "opencode" };
  assert.equal(items.length, Object.keys(marks).length);
  for (const [name, file] of Object.entries(marks)) {
    const mark = readFileSync(new URL(`../spa/src/assets/harnesses/${file}.svg`, project), "utf8").trim();
    assert.ok(items.some(item => item.includes(mark) && item.includes(`</span>${name}`)), name);
  }
});

it("shows shipped features and identifies the experimental voice agent", () => {
  for (const name of ["project", "dashboard", "alerts", "voice", "editor", "devices", "terminal", "review"]) {
    assert.ok(html.includes(`/${name}.webp`), name);
  }
  assert.match(html, /Experimental/);
  assert.doesNotMatch(html, /screen concept|editor concept|\b(?:boards?|kanban)\b/i);
  assert.ok(!existsSync(new URL("generated/app/board.webp", landing)));
});

it("follows the offline map from an assignment through the phone reply and merge", () => {
  for (const scene of ["dashboard-review", "selected", "answered", "commented", "merged"]) {
    assert.ok(html.includes(`/${scene}.webp`), scene);
  }
  for (const group of ["tasks", "answer", "workspace", "changes"]) {
    assert.ok(html.split(`type="radio" name="${group}"`).length >= 3, group);
  }
  assert.match(html, /worktree/i);
  assert.match(html, /#208/);
  assert.match(html, /#209/);
});

it("leads to the invite waitlist and scopes connection privacy", () => {
  assert.match(html, /href="#waitlist"[^>]*>Join the waitlist/);
  assert.match(html, /id="waitlist"/);
  assert.match(html, /data-waitlist-email/);
  assert.match(html, /waitlist-boot.js/);
  assert.match(html, /WebRTC encrypts traffic end to end between your app and bridge, including through TURN/);
  assert.match(html, /For personal HTTPS, who can read traffic depends on where your TLS or private tunnel ends/);
  assert.match(html, /Cloudflare can read your code, prompts and terminal traffic on this connection/);
});

it("answers the cost question and explains invite preview limits", () => {
  assert.doesNotMatch(html, /\b(?:free|alpha)\b/i);
  assert.match(html, /<summary>What does it cost\?<\/summary>/);
  assert.ok(html.includes(
    "Build is in an invite preview. Preview accounts have usage limits, which may change. " +
    "You pay your model providers as you do now. Build is open source under AGPL-3.0, " +
    "so you can also host it yourself."
  ));
  assert.ok(html.includes("Accounts are invite-only during the preview, with usage limits that may change."));
});

it("ships the phone layouts and describes access on each platform", () => {
  for (const name of ["dashboard", "dashboard-review", "review", "commented", "merged", "editor", "terminal"]) {
    assert.ok(html.includes(`/${name}-phone.webp`), name);
  }
  assert.ok(html.includes("Voice is off by default. It uses a voice service you set up on one of your computers."));
  assert.doesNotMatch(html, /runs on your own hardware/i);
  assert.match(html, /Apple silicon/);
  assert.match(html, /Intel/);
  assert.match(html, /To use hosted HTTPS, your account needs tunnel access and your bridge must be set up for it\./);
});

it("ships only the current homepage and fingerprints each film and poster", () => {
  const directory = new URL("generated/", landing);
  for (const name of ["lab", "hero-boot.js", "film-boot.js"]) {
    assert.equal(existsSync(new URL(name, directory)), false, name);
  }
  for (const [name, limit] of Object.entries({
    "day-phone.webp": 70000, "day.webp": 100000,
    "day-phone.mp4": 8000000, "day.mp4": 12000000,
  })) {
    const [stem, ext] = name.split(".");
    const asset = html.match(new RegExp(`/landing/generated/(_astro/${stem}\\.[a-zA-Z0-9_-]{8}\\.${ext})"`));
    assert.ok(asset, `expected a content hash on ${name}`);
    assert.ok(!existsSync(new URL(name, directory)), name);
    const size = readFileSync(new URL(asset[1], directory)).length;
    assert.ok(size > 0 && size < limit, `${name} is ${size} bytes`);
  }
});

it("keeps the film in the hero and ships no retired scene pictures", () => {
  for (const name of ["walk", "cafe"]) {
    for (const suffix of ["", "-phone"]) {
      const path = `generated/${name}${suffix}.webp`;
      assert.ok(!html.includes(path), path);
      assert.ok(!existsSync(new URL(path, landing)), path);
    }
  }
  assert.doesNotMatch(html, /At the café/);
  assert.match(html, /A question/);
  assert.match(html, /Merge the change/);
});
