import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { installBridgeHttpIpc } from "../src/bridge-http-ipc.mjs";
import { APP_URL } from "../src/security-policy.mjs";

const file = { kind: "file", workspace_id: "workspace", source_id: "source", path: "video.webm" };
const library = { kind: "project_asset", project_id: "project", asset_id: "asset", version: 2 };
const tag = '"' + "a".repeat(64) + '"';
const replacement = '"' + "b".repeat(64) + '"';
const bridgeOrigin = "https://bridge.test";
const span = (length, headers = {}) => ({
  "Content-Length": String(length), "Content-Type": "video/webm", ETag: tag, ...headers,
});

async function setup(t, answer, { assets = 1, library = 1, origin = bridgeOrigin, chooseDestination } = {}) {
  let invoke;
  const calls = [];
  const contents = new EventEmitter();
  contents.mainFrame = { url: APP_URL };
  const auth = { generation: 1, accessToken: "fixture-account-token" };
  const ipc = installBridgeHttpIpc({
    ipcMain: { handle: (_channel, handler) => { invoke = handler; } },
    getWebContents: () => contents,
    getAuth: () => auth,
    chooseAssetDestination: chooseDestination,
    manifest: { version: 1, operations: [] },
    async fetch(url, init) {
      if (url.endsWith("/http-credentials")) return Response.json({
        issuer: "https://getbuild.ing",
        account_id: "account", device_id: "device", family_id: "family", endpoint_epoch: "epoch",
        origin, expires_at: Math.floor(Date.now() / 1000) + 180,
        access_token: "fixture-bridge-token", scope: "bridge:read",
      });
      if (url === origin + "/v1/sessions" && init.method === "POST") return Response.json({
        session_id: "session", opening_generation: "generation",
        grant_expires_at: new Date(Date.now() + 30_000).toISOString(),
        greeting: { bridge_epoch: "bridge" },
        transport: {
          resource_manifest_version: 1, operation_ids: [], durable_events: false, terminal: "webrtc",
          asset_stream: { version: assets }, library_asset_stream: { version: library },
        },
      });
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      calls.push({ url, init });
      return answer(init);
    },
  });
  ipc.attach(contents);
  t.after(() => ipc.clear());
  const top = { sender: contents, senderFrame: contents.mainFrame };
  const call = (method, args, event = top) => invoke(event, method, args);
  const get = async (...args) => {
    const result = await call(...args);
    assert.equal(result.ok, true, JSON.stringify(result.error));
    return result.value;
  };
  const { handle } = await get("resume", [{ deviceId: "device", familyId: "family", endpointEpoch: "epoch" }]);
  await get("open", [handle, "1"]);
  return { call, get, handle, auth, contents, calls };
}

test("asset IPC sends a private exact scoped GET and reads bounded binary chunks", async (t) => {
  const bytes = Uint8Array.from({ length: 280_000 }, (_, index) => index % 251);
  for (const origin of [bridgeOrigin, "https://device.hosted.test"]) {
    const h = await setup(t, () => new Response(bytes, {
      status: 206, headers: span(bytes.length, { "Content-Range": "bytes 200-280199/300000" }),
    }), { origin });
    const head = await h.get("assetOpen", [h.handle, "read", library, { range: { start: 200, end: 280200 }, etag: tag }]);
    assert.equal(head.status, 206);
    assert.equal(JSON.stringify(head).includes("fixture-bridge-token"), false);
    const [{ url, init }] = h.calls;
    assert.equal(url, origin + "/v1/assets");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.equal(init.headers.Origin, "https://getbuild.ing");
    assert.equal(init.headers.Authorization, "Bearer fixture-bridge-token");
    assert.equal(init.headers["X-Build-Session"], "session");
    assert.equal(init.headers.Range, "bytes=200-280199");
    assert.equal(init.headers["If-Match"], tag);
    assert.deepEqual(JSON.parse(Buffer.from(init.headers["X-Build-Asset"], "base64url")), library);
    const first = await h.get("assetRead", ["read"]);
    const last = await h.get("assetRead", ["read"]);
    assert.equal(first.done, false);
    assert.ok(first.bytes.length <= 256 * 1024);
    assert.equal(last.done, true);
    assert.deepEqual(Buffer.concat([first.bytes, last.bytes]), Buffer.from(bytes));
  }
});

test("asset IPC rejects unauthorized frames, malformed selectors, and unoffered capabilities", async (t) => {
  const h = await setup(t, () => { throw Error("unexpected request"); }, { library: 2 });
  const invalid = async (locator, options = {}) =>
    (await h.call("assetOpen", [h.handle, "read", locator, options])).error.code;
  assert.equal((await h.call("assetOpen", [h.handle, "read", file, {}], {
    sender: h.contents, senderFrame: { url: APP_URL },
  })).error.code, "untrusted_caller");
  assert.equal(await invalid({ ...file, url: "https://outside.test" }), "invalid_params");
  assert.equal(await invalid({ kind: "file", path: "bare" }), "invalid_params");
  assert.equal(await invalid(file, { range: { start: 1, end: 1 } }), "invalid_params");
  assert.equal(await invalid(file, { etag: "*" }), "invalid_params");
  assert.equal(await invalid(library), "unsupported_operation");
  const legacy = await setup(t, () => { throw Error("unexpected request"); }, { assets: 2 });
  assert.equal((await legacy.call("assetOpen", [legacy.handle, "read", file, {}])).error.code, "unsupported_operation");
  assert.equal(h.calls.length + legacy.calls.length, 0);
});

test("asset IPC suppresses active MIME and refuses changed versions and short bodies", async (t) => {
  const h = await setup(t, () => new Response("ab", {
    headers: span(3, { "Content-Type": "image/svg+xml", ETag: replacement }),
  }));
  assert.equal((await h.call("assetOpen", [h.handle, "change", file, { etag: tag }])).error.code, "asset_changed");
  const opened = await h.get("assetOpen", [h.handle, "short", file, {}]);
  assert.equal(opened.headers["Content-Type"], "application/octet-stream");
  await h.get("assetRead", ["short"]);
  assert.equal((await h.call("assetRead", ["short"])).error.code, "asset_incomplete");
});

test("asset reads cancel during a pending pull and fence revoked or replaced owners", async (t) => {
  let awaitingPull;
  let canceled = 0;
  const h = await setup(t, () => new Response(new ReadableStream({
    pull() { awaitingPull(); return new Promise(() => {}); },
    cancel() { canceled++; },
  }, { highWaterMark: 0 }), { headers: span(3) }));
  for (const end of ["cancel", "sign-out", "navigation"]) {
    const ready = Promise.withResolvers();
    awaitingPull = ready.resolve;
    await h.get("assetOpen", [h.handle, end, file, {}]);
    const read = h.call("assetRead", [end]);
    await ready.promise;
    if (end === "navigation") h.contents.emit("did-navigate");
    else if (end === "sign-out") h.auth.generation++;
    else await h.get("assetClose", [end]);
    if (end === "sign-out") await h.call("assetRead", [end]);
    assert.equal((await read).ok, false);
    if (end === "sign-out") h.auth.generation--;
  }
  assert.equal(canceled, 3);
});

test("native saves commit exact bytes only to the selected destination", async (t) => {
  const { mkdtemp, readFile, readdir, rm, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const directory = await mkdtemp(join(process.env.TMPDIR || "/tmp", "desktop-asset-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const destination = join(directory, "saved");
  await writeFile(destination, "previous");
  let payload = "abc";
  let suggested;
  const h = await setup(t, () => new Response(payload, { headers: span(3) }), {
    async chooseDestination(name) { suggested = name; return destination; },
  });
  assert.equal(await h.get("assetSave", [h.handle, "save", file, { name: "../video.webm", size: 3, etag: tag }]), true);
  assert.equal(suggested, "video.webm");
  assert.equal(await readFile(destination, "utf8"), "abc");
  payload = "xy";
  assert.equal((await h.call("assetSave", [h.handle, "next", file, { name: "name", size: 3, etag: tag }])).error.code, "asset_incomplete");
  assert.equal(await readFile(destination, "utf8"), "abc");
  assert.deepEqual(await readdir(directory), ["saved"]);
});

test("a dismissed picker or cancellation during selection starts no asset request", async (t) => {
  const selected = Promise.withResolvers();
  const h = await setup(t, () => { throw Error("unexpected request"); }, {
    chooseDestination: () => selected.promise,
  });
  const saving = h.call("assetSave", [h.handle, "save", file, { name: "resource", size: 3 }]);
  await h.get("assetClose", ["save"]);
  selected.resolve("/unused");
  assert.equal((await saving).error.code, "canceled");
  assert.equal(h.calls.length, 0);
  const canceled = await setup(t, () => { throw Error("unexpected request"); }, {
    chooseDestination: () => undefined,
  });
  assert.equal(await canceled.get("assetSave", [canceled.handle, "save", file, { name: "resource", size: 3 }]), false);
  assert.equal(canceled.calls.length, 0);
});

test("replacement during the picker rejects the reopen and removes its temporary file", async (t) => {
  const { mkdtemp, readFile, readdir, rm, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const directory = await mkdtemp(join(process.env.TMPDIR || "/tmp", "desktop-asset-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const destination = join(directory, "saved");
  await writeFile(destination, "previous");
  let version = tag;
  const h = await setup(t, ({ headers }) => {
    if (headers["If-Match"] && headers["If-Match"] !== version) return new Response(null, { status: 412 });
    return new Response("abc", { headers: span(3, { ETag: version }) });
  }, {
    async chooseDestination() { version = replacement; return destination; },
  });

  const probe = await h.get("assetOpen", [h.handle, "probe", file, {}]);
  await h.get("assetClose", ["probe"]);
  const save = await h.call("assetSave", [h.handle, "save", file, {
    name: "saved", etag: probe.headers.ETag, size: probe.length,
  }]);
  assert.equal(save.error.code, "asset_changed");
  assert.equal(h.calls.at(-1).init.headers["If-Match"], tag);
  assert.equal(await readFile(destination, "utf8"), "previous");
  assert.deepEqual(await readdir(directory), ["saved"]);
});
