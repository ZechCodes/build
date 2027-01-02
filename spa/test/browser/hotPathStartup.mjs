import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { build } from "vite";
import { installHotPathMetrics, openProbe } from "./hotPathMetrics.mjs";

const origin = "https://build.fixture.test";
const mime = new Map([
  [".html", "text/html"], [".js", "text/javascript"], [".css", "text/css"], [".json", "application/json"],
  [".woff2", "font/woff2"], [".svg", "image/svg+xml"], [".wasm", "application/wasm"],
]);

export async function buildStartupAssets() {
  const bundle = await build({ logLevel: "silent", build: { write: false } });
  const assets = new Map(bundle.output.map((asset) => [asset.fileName,
    asset.type === "chunk" ? asset.code : Buffer.from(asset.source)]));
  assets.set("theme-boot.js", await readFile(new URL("../../public/theme-boot.js", import.meta.url)));
  return assets;
}

// Start from the on-disk cache format rather than reaching the gate by
// setting its connection state. The separate seed document is never timed.
async function seedReplica(records) {
  const request = indexedDB.open("build-cache", 5);
  request.onupgradeneeded = () => {
    const db = request.result;
    db.createObjectStore("records").createIndex("at", "at");
    const operations = db.createObjectStore("write-operations-v1");
    operations.createIndex("namespace", "namespace");
    operations.createIndex("overlayNamespace", "overlayNamespace");
    db.createObjectStore("write-leases-v1");
  };
  const db = await new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const tx = db.transaction("records", "readwrite");
  const complete = new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error);
  });
  for (const [index, [key, value]] of records.entries()) {
    tx.objectStore("records").put({ value, at: Date.now(), order: index, write: `fixture:${index}` }, key);
  }
  await complete;
  db.close();
}

const device = { id: "fixture-device", name: "Synthetic computer", status: "offline" };
const project = {
  id: "fixture-project", project_id: "fixture-project", entity_id: "fixture-owner",
  deviceId: device.id, projectKey: `${device.id}/fixture-project`, name: "Synthetic project", sources: [],
};
const deviceRecord = (kind, value) => [`${device.id}||${kind}|`, value];
function startupRecords(shape) {
  const items = Array.from({ length: shape.board }, (_, index) => ({
    kind: "workspace", entity_id: `fixture-owner-${index}`, workspace_id: `workspace-${index}`,
    project_id: project.id, name: `Synthetic workspace ${index}`, deviceId: device.id,
    agents: [], last_activity_ms: Date.now(),
  }));
  const at = new Date().toISOString();
  const tasks = Array.from({ length: shape.board }, (_, index) => ({
    id: `fixture-task-${index}`, number: index + 1, title: `Synthetic task ${index}`,
    project_id: project.id, state: "open", status: "in_progress", assignee: { kind: "user" },
    created_at: at, updated_at: at,
  }));
  return [
    ["||devices|", [device]], deviceRecord("projects", [project]),
    [`${device.id}|${project.id}|tracker-tasks|`, { tasks, columns: [] }],
    deviceRecord("feed", { items, runs: [], plans: [] }),
    deviceRecord("workspaces", items.map((row) => ({ ...row, id: row.workspace_id, status: "ready" }))),
  ];
}

export async function runStartup(page, assets, cpuRate, shape, warm) {
  await page.context().unrouteAll();
  await page.unrouteAll();
  await page.context().route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const path = url.pathname;
    if (path === "/seed") return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Fixture seed</title>" });
    if (path === "/api/devices") return route.fulfill({ json: { devices: warm ? [device] : [] } });
    const name = path === "/app/" ? "index.html" : path.replace("/app/static/", "");
    const body = assets.get(name);
    if (body === undefined) return route.fulfill({ status: 404, body: "" });
    const served = name === "index.html" ? body.toString().replace("{{ACCOUNT_ID}}", "fixture-account")
      .replace("{{BRIDGE_HTTP_ORIGINS}}", "") : body;
    return route.fulfill({ contentType: mime.get(extname(name)) || "application/octet-stream", body: served });
  });
  if (warm) {
    await page.goto(`${origin}/seed`);
    await page.evaluate(seedReplica, startupRecords(shape));
  }
  const endpoint = warm ? { selector: '#root a[href*="/tasks/fixture-task-0"]' }
    : { selector: "#root h1", text: "Welcome to Build" };
  const hash = warm ? `#/device/${device.id}/project/${project.id}` : "";
  await page.addInitScript(installHotPathMetrics);
  await page.addInitScript((expected) => {
    if (location.pathname !== "/app/") return;
    // Init script ordering is unspecified. The first frame runs after both.
    requestAnimationFrame(() => window.__hotPath.arm(expected, true));
  }, endpoint);
  const probe = await openProbe(page, cpuRate);
  return probe.measure(endpoint, () => page.goto(`${origin}/app/${hash}`, { waitUntil: "commit" }), { navigation: true });
}
