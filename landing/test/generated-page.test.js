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
  for (const [, path] of html.matchAll(/(?:src|srcset|href|data-(?:evening-)?(?:phone-)?film)="\/landing\/([^"?#]+)/g)) {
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

it("shares the same 1200 by 630 Trailhead image on Open Graph and Twitter", () => {
  const path = "assets/your-agents.png";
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
  assert.match(html, /Already experimental/);
  assert.doesNotMatch(html, /screen concept|editor concept|kanban/i);
  assert.ok(!existsSync(new URL("generated/app/board.webp", landing)));
});

it("follows the offline map from an assignment through the phone reply and merge", () => {
  for (const scene of ["feedback", "why", "selected", "answered", "resumed", "commented", "merged"]) {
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
  assert.ok(html.includes("Cloudflare tunnels encrypt traffic in transit, but TLS terminates at Cloudflare’s edge, not at your Build bridge."));
});

it("answers the cost question and explains invite-only alpha limits", () => {
  assert.doesNotMatch(html, /\bfree\b/i);
  assert.match(html, /<summary>What does it cost\?<\/summary>/);
  assert.ok(html.includes(
    "Build is in an invite-only alpha. Usage limits may change. " +
    "You pay your model providers as you do now. Build is open source under AGPL-3.0, " +
    "so you can also host it yourself."
  ));
  assert.match(html, /Join Build’s invite-only alpha\.<\/h2>\s*<p>Usage limits may change during the alpha\.<\/p>/);
  assert.doesNotMatch(html, /invite preview|preview accounts/i);
});

it("ships the phone layouts and describes access on each platform", () => {
  for (const name of ["dashboard", "review", "commented", "merged", "editor", "terminal"]) {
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
    "evening-phone.webp": 70000, "evening.webp": 100000,
    "evening-phone.mp4": 8000000, "evening.mp4": 12000000,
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

});

it("carries the promise from the first screen into the share card", () => {
  const promise = "Your agents. Your machines. Your life.";
  const description = "Orchestrate coding agents on your own hardware. Keep your projects moving wherever life takes you.";
  assert.ok(html.includes(`<title>Build — ${promise}</title>`));
  assert.equal(html.match(/<h1[^>]*>(.*?)<\/h1>/s)[1].replace(/<br\s*\/?>/g, " ").trim(), promise);
  assert.ok(html.includes(`<p>${description}</p>`));
  for (const prefix of ["og:", "twitter:"]) {
    assert.ok(html.includes(`"${prefix}title" content="Build — ${promise}"`));
    assert.ok(html.includes(`"${prefix}description" content="${description}"`));
  }
});

it("follows Trailhead through six chapters and separates alpha, experiments and plans", () => {
  let position = 0;
  for (const title of [
    "Start with an outcome.", "Let the agents work together.", "Get on with your day.",
    "Go as deep as you want.", "Ship with confidence.", "All of it happens on your terms.",
    "This is just the beginning.", "Try it in the alpha", "Already experimental", "What’s coming",
    'id="waitlist"',
  ]) {
    position = html.indexOf(title, position);
    assert.ok(position > 0, title);
  }
  assert.ok(html.includes('href="#privacy-summary"'));
  assert.match(html, /Project Builder/);
  assert.ok(html.includes("Say you’re building Trailhead, a hiking app. Ask your Project Builder to make its maps work offline."));
  assert.ok(html.includes("They fix it together. Your agents manage their own tasks. You see the progress without maintaining another issue tracker."));
  assert.ok(html.includes("Build stores your working files on hardware you control. Model requests still go to your providers."));
  assert.doesNotMatch(html, /Your project stays|keep the task board up to date/);
});

it("keeps the voice conversation together in the experimental group", () => {
  const experiment = html.slice(html.indexOf('class="experimental"'), html.indexOf('class="planned"'));
  assert.ok(experiment.includes("Dictate messages with local speech-to-text"));
  assert.ok(experiment.includes("Talk to Build."));
  assert.equal(experiment.match(/<dd>/g).length, 4);
  assert.ok(experiment.includes("Yes. Claude Code tested it in airplane mode."));
  assert.ok(experiment.includes("Voice is off by default. It uses a voice service you set up on one of your computers."));
  assert.equal(html.match(/Talk to Build\./g).length, 1);
  assert.equal(html.match(/Voice is off by default/g).length, 1);
  assert.ok(html.indexOf('id="terms"') < html.indexOf('id="voice"'));
});

it("shows the working machine and both remote views, with explicit rollout stages", () => {
  const machines = html.match(/<section[^>]*aria-labelledby="terms"[^>]*>(.*?)<\/section>/s)[1];
  for (const pane of ["devices", "dashboard", "resumed", "review"]) {
    assert.ok(machines.includes(`/${pane}.webp`), pane);
  }
  assert.ok(html.includes("#209</span> Test downloads in airplane mode"));
  const roadmap = html.slice(html.indexOf('aria-labelledby="future"'), html.indexOf('id="waitlist"'));
  assert.equal(roadmap.match(/<ul>/g).length, 3);
  for (const status of ["Available now", "Experimental", "Planned"]) assert.ok(roadmap.includes(status));
});

it("selects the dark art in markup, even without JavaScript", () => {
  assert.ok(html.includes('name="color-scheme" content="light dark"'));
  const pictures = [...html.matchAll(/<picture[^>]*>(.*?)<\/picture>/gs)];
  assert.ok(pictures.length >= 16);
  for (const [, picture] of pictures) {
    const sources = [...picture.matchAll(/<source[^>]*>/g)].map(m => m[0]);
    const dark = sources.filter(source => source.includes("prefers-color-scheme: dark"));
    assert.equal(dark.length, sources.length === 3 ? 2 : 1);
    assert.equal(dark[0], sources[0]);
    if (dark.length === 2) assert.match(dark[0], /max-width: 760px/);
    for (const source of dark) assert.match(source, /app\/dark\/|_astro\/evening/);
  }
});
