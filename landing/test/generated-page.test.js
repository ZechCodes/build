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
  assert.match(html, /property="og:image" content="https:\/\/getbuild.ing\/landing\/assets\/social-preview.png"/);
  assert.ok(html.includes('href="/docs"'));
  assert.ok(html.includes('href="{{repository_url}}"'));
});

it("shows a responsive still before opting into silent playback", () => {
  const video = html.match(/<video\b[^>]*>/)?.[0];
  assert.ok(video, "the day's film");
  for (const attribute of ["muted", "playsinline", "loop", 'preload="none"']) assert.ok(video.includes(attribute));
  assert.doesNotMatch(video, / src=|autoplay/);
  assert.match(html, /<picture[^>]*>.*?fetchpriority="high"/s);
  assert.doesNotMatch(html, /<canvas|hero-boot|film-boot|data-stage|data-hero-field/);
});

it("shows shipped features and identifies the experimental voice agent", () => {
  for (const name of ["board", "project", "dashboard", "alerts", "voice", "editor", "review"]) {
    assert.ok(html.includes(`/${name}.webp`), name);
  }
  assert.match(html, /Experimental/);
  assert.doesNotMatch(html, /screen concept|editor concept/i);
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

it("ships the phone layouts and describes access on each platform", () => {
  for (const name of ["board", "dashboard", "project", "review", "editor"]) {
    assert.ok(html.includes(`/${name}-phone.webp`), name);
  }
  assert.ok(html.includes("Voice is off by default. It uses a voice service you set up on one of your computers."));
  assert.doesNotMatch(html, /runs on your own hardware/i);
  assert.match(html, /Apple silicon/);
  assert.match(html, /Intel/);
  assert.match(html, /To use hosted HTTPS, your account needs tunnel access and your bridge must be set up for it\./);
});

it("keeps the first paint small and ships only the current homepage", () => {
  const directory = new URL("generated/", landing);
  for (const name of ["lab", "hero-boot.js", "film-boot.js"]) {
    assert.equal(existsSync(new URL(name, directory)), false, name);
  }
  for (const [name, limit] of Object.entries({
    "day-phone.webp": 60000, "day.webp": 100000,
    "day-phone.mp4": 1800000, "day.mp4": 3000000,
  })) {
    const size = readFileSync(new URL(name, directory)).length;
    assert.ok(size > 0 && size < limit, `${name} is ${size} bytes`);
  }
});
