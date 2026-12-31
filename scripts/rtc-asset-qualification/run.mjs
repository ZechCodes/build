// Run against an already built, instrumented download_bench example.
import assert from "node:assert/strict";
import { X509Certificate, createHash, randomBytes, randomInt } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "../../spa/node_modules/playwright-core/index.mjs";
import { build } from "../../spa/node_modules/vite/dist/node/index.js";

const [route, legacy = ""] = process.argv.slice(2);
assert(["direct", "turn"].includes(route));
assert(["", "client", "bridge"].includes(legacy));
const envPath = (key) => {
  assert(process.env[key], `${key} must name an isolated fixture path`);
  return resolve(process.env[key]);
};
const output = envPath("RTC_RESULT_DIR");
const binary = envPath("RTC_BENCH_BINARY");
const media = envPath("RTC_BENCH_MEDIA");
const issuer = envPath("RTC_BENCH_ISSUER");
const python = envPath("RTC_BENCH_PYTHON");
const root = fileURLToPath(new URL("../../", import.meta.url));
const digest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
if (!legacy) {
  const worker = resolve(issuer, "../../../spa/public/sw.js");
  assert.equal(digest(worker), digest(join(root, "spa/public/sw.js")), "The issuer must serve this browser build's service worker");
}
const isolated = mkdtempSync(join(output, `${route}-${legacy || "stream"}-`));
const repo = join(isolated, "repo");
const stops = [];
const record = (check, details) => console.log(JSON.stringify({ route, legacy: legacy || undefined, check, ...details }));

function start(program, args, extra = {}) {
  const child = spawn(program, args, { cwd: isolated,
    env: { PATH: process.env.PATH, HOME: isolated, TMPDIR: isolated, ...extra },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.once("error", (error) => child.stdout.destroy(error));
  child.stderr.on("data", (data) => process.stderr.write(data));
  stops.push(() => child.kill());
  return child;
}

async function ready(child) {
  for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
    if (line.startsWith("{")) return JSON.parse(line);
  }
  throw new Error("The synthetic fixture exited before announcing its connection");
}

async function localTurn() {
  const address = Object.values(networkInterfaces()).flat().find((entry) => entry.family === "IPv4" && !entry.internal).address;
  const port = randomInt(30_000, 40_000);
  const credential = randomBytes(24).toString("hex");
  const child = start(envPath("TURN"), ["-n", "--listening-ip=127.0.0.1", `--relay-ip=${address}`,
    `--listening-port=${port}`, "--no-cli", "--no-tls", "--no-dtls", "--no-tcp", "--no-tcp-relay",
    "--no-multicast-peers", "--lt-cred-mech", "--realm=fixture.invalid", `--user=probe:${credential}`,
    "--fingerprint", "--denied-peer-ip=0.0.0.0-255.255.255.255", `--allowed-peer-ip=${address}`,
    `--pidfile=${join(isolated, "turn.pid")}`, "--log-file=stdout", "--relay-threads=2",
  ], { LD_LIBRARY_PATH: envPath("TURN_LIBS") });
  child.stdout.resume();
  await sleep(400);
  assert.equal(child.exitCode, null, "The loopback TURN server stopped");
  return { urls: [`turn:127.0.0.1:${port}?transport=udp`], username: "probe", credential };
}

async function bundle() {
  await build({ root: join(root, "spa"), configFile: false, logLevel: "error",
    resolve: { alias: { "/src": join(root, "spa/src"), "@build/secure-transport": join(root, "transport/js/src/build.js") } },
    plugins: [{ name: "sodium-package-resolution", enforce: "pre", resolveId(source, importer) {
      if (source === "./libsodium.mjs" && importer?.includes("libsodium-wrappers")) {
        return join(root, "spa/node_modules/libsodium/dist/modules-esm/libsodium.mjs");
      }
    } }],
    build: { outDir: join(isolated, "assets"), target: "esnext", minify: false,
      lib: { entry: fileURLToPath(new URL("browser.js", import.meta.url)), formats: ["es"], fileName: () => "checks.mjs" },
      rolldownOptions: { output: { codeSplitting: false } },
    },
  });
}

function syntheticFiles() {
  const git = (...args) => execFileSync("git", args, { cwd: isolated, env: { HOME: isolated, PATH: process.env.PATH } });
  git("init", "-q", "-b", "main", "repo");
  git("-C", "repo", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture");
  for (const name of ["video.webm", "small.png"]) copyFileSync(join(media, name), join(repo, name));
  const source = join(isolated, "isolated-source");
  mkdirSync(source);
  copyFileSync(join(media, "video.webm"), join(source, "video.webm"));
  return source;
}

async function exactSave(page, name) {
  const [download, pages] = await Promise.all([
    page.waitForEvent("download", { timeout: 120_000 }),
    page.evaluate((path) => rtcAssetChecks.save(path), name),
  ]);
  assert.equal(download.suggestedFilename(), name);
  const hash = digest(join(repo, name));
  assert.equal(digest(await download.path()), hash, "Saved bytes differ from the synthetic input");
  assert.equal(pages > 0, Boolean(legacy), "Unexpected use of the paged read");
  await download.delete();
  record("exact-save", { name, pages, sha256: hash });
}

async function checks(page, source) {
  await exactSave(page, legacy ? "small.png" : "video.webm");
  if (legacy) return;
  const preview = await page.evaluate(() => rtcAssetChecks.preview());
  assert(preview.bytesAtFrame > 0 && preview.bytesAtFrame < statSync(join(repo, "video.webm")).size);
  record("progressive-seek", preview);
  writeFileSync(join(isolated, "busy"), "");
  record("slow-reader-and-queued-seek", await page.evaluate(() => rtcAssetChecks.slow()));
  rmSync(join(isolated, "busy"));
  await page.evaluate(() => rtcAssetChecks.hold());
  renameSync(join(repo, "video.webm"), join(isolated, "old.webm"));
  copyFileSync(join(media, "small.png"), join(repo, "video.webm"));
  record("replacement", await page.evaluate(() => rtcAssetChecks.replaced()));
  renameSync(join(isolated, "old.webm"), join(repo, "video.webm"));
  const revoked = await page.evaluate((path) => rtcAssetChecks.revoke(path), source);
  const sourceDigest = digest(join(source, "video.webm"));
  assert.equal(sourceDigest, digest(join(media, "video.webm")));
  const original = readFileSync(join(repo, "video.webm")).subarray(0, 4096);
  assert.equal(revoked.originalRoot.bytes, original.length);
  assert.equal(revoked.originalRoot.sha256, createHash("sha256").update(original).digest("hex"));
  record("revoked-source", { ...revoked, unchanged: true, sourceDigest });
  record("disconnect", await page.evaluate(() => rtcAssetChecks.disconnect()));
}

async function run() {
  const source = syntheticFiles();
  await bundle();
  const config = await ready(start(python, ["-I", issuer, isolated]));
  const certificates = { SSL_CERT_FILE: join(isolated, "ca.pem"), SSL_CERT_DIR: join(isolated, "empty-ca-dir") };
  Object.assign(config, await ready(start(binary, [], certificates)), { legacy });
  if (route === "turn") config.turn = await localTurn();
  const cert = new X509Certificate(readFileSync(join(isolated, "cert.pem")));
  const pin = createHash("sha256").update(cert.publicKey.export({ type: "spki", format: "der" })).digest("base64");
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
    args: [`--ignore-certificate-errors-spki-list=${pin}`], downloadsPath: join(isolated, "downloads") });
  stops.push(() => browser.close());
  const page = await browser.newPage();
  page.on("pageerror", (error) => console.error(error.message));
  await page.goto(`${config.hostedOrigin}/app/bench`);
  await page.evaluate(async () => {
    await navigator.serviceWorker.register("/app/sw.js", { scope: "/app/" });
    await navigator.serviceWorker.ready;
    window.showSaveFilePicker = undefined;
  });
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  await page.addScriptTag({ type: "module", path: join(isolated, "assets/checks.mjs") });
  await page.waitForFunction(() => Boolean(window.rtcAssetSmoke));
  const selected = await page.evaluate((options) => rtcAssetSmoke(options), config);
  assert.equal(selected, route, "The nominated path differs from the requested path");
  record("selected", { selected });
  await checks(page, source);
}

let cleaning;
function cleanup() {
  return cleaning ??= (async () => {
    for (const stop of stops.reverse()) await stop();
    rmSync(isolated, { force: true, recursive: true });
  })();
}

process.once("SIGTERM", () => void cleanup().finally(() => process.exit(143)));
try { await run(); }
finally { await cleanup(); }
