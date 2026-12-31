import * as transport from "@build/secure-transport";
import { assetBytes } from "/src/core/assetStream.js";
import { greetBridge } from "/src/core/changeEvents.js";
import { adoptBridgeSelection, adoptDeviceSession, greetingInFlight } from "/src/core/deviceContexts.js";
import { scopeFor } from "/src/core/cacheScope.js";
import { downloadFile } from "/src/core/fileDownload.js";
import { openPeerLink } from "/src/core/peerLink.js";
import { createRelayRendezvous } from "/src/core/rendezvous.js";
import { openSession } from "/src/core/session.js";
import { renderFilesTab } from "/src/views/files.js";

const VIDEO = "video.webm";
const CREDIT_BYTES = 8 * 16_000;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function requireThat(ok, label) {
  if (!ok) throw new Error(label);
}

async function until(read, label) {
  const end = performance.now() + 8_000;
  for (; performance.now() < end; await delay(30)) {
    const value = read();
    if (value) return value;
  }
  throw new Error(label);
}

async function refusal(read, codes) {
  try {
    await read();
  } catch (error) {
    const code = typeof error.code === "string" ? error.code : error.name;
    if (codes.includes(code)) return code;
    throw error;
  }
  throw new Error(`Expected a refusal (${codes.join(", ")})`);
}

async function incomplete(asset, codes) {
  const reader = asset.stream.getReader();
  let buffered = 0;
  const code = await refusal(async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffered += value.byteLength;
      requireThat(buffered <= CREDIT_BYTES, "Output continued past the outstanding credit after authority ended");
    }
  }, codes);
  return { code, buffered };
}

function meter(assets) {
  const opens = [];
  const open = assets.open;
  assets.open = async (locator, how) => {
    const row = { path: locator.path, range: how?.range, etag: how?.etag, bytes: 0 };
    opens.push(row);
    const read = await open(locator, how);
    const count = new TransformStream({ transform(bytes, out) { row.bytes += bytes.byteLength; out.enqueue(bytes); } });
    return { ...read, stream: read.stream.pipeThrough(count) };
  };
  return { opens, restore: () => { assets.open = open; } };
}

function readyVideo(video) {
  return new Promise((resolve, reject) => {
    if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) return resolve();
    video.addEventListener("loadeddata", resolve, { once: true });
    video.addEventListener("error", () => reject(new Error("Video could not reach its first frame")), { once: true });
  });
}

async function seekVideo(video, fraction) {
  await new Promise((resolve, reject) => {
    video.addEventListener("seeked", resolve, { once: true });
    video.addEventListener("error", () => reject(new Error("Video seek failed")), { once: true });
    video.currentTime = video.duration * fraction;
  });
  return video.currentTime / video.duration;
}

async function preview(assets, session, scope, call) {
  const monitor = meter(assets);
  const container = document.createElement("main");
  document.body.append(container);
  const rendered = renderFilesTab(container, { scope, cacheScope: scopeFor(session.deviceId), callRpc: call });
  try {
    const row = await until(() => container.querySelector(`.frow[data-path="${VIDEO}"]`), "No video in Files");
    for (const type of ["click", "dblclick"]) row.dispatchEvent(new MouseEvent(type, { bubbles: true }));
    const video = await until(() => container.querySelector("video.fmedia"), "No Files video preview");
    await readyVideo(video);
    const bytesAtFrame = monitor.opens.reduce((sum, open) => sum + open.bytes, 0);
    const position = await seekVideo(video, 0.7);
    const ranges = monitor.opens.filter((open) => open.range);
    requireThat(new URL(video.currentSrc).pathname.startsWith("/app/.media/"), "Expected the service-worker media URL");
    requireThat(Math.abs(position - 0.7) < 0.03, "Unexpected seek position");
    requireThat(ranges.length > 0 && ranges.every((range) => range.etag === ranges[0].etag && range.etag), "Video ranges used different versions");
    return { position, bytesAtFrame, ranges: ranges.map(({ range }) => range) };
  } finally {
    rendered.dispose?.();
    container.remove();
    monitor.restore();
  }
}

async function connect({ pinned, relayUrl, turn, legacy }) {
  let pushes = 0;
  const deviceId = "dev-relay-device";
  const rendezvous = createRelayRendezvous({ deviceId, relayUrl, transport, WebSocketImpl: WebSocket,
    fetchToken: () => "fixture", getPinnedDeviceKey: () => pinned });
  const session = await openSession({ deviceId, transport, rendezvous,
    onPush(event) { if (event.type === "bench.output") pushes += 1; } });
  const link = await openPeerLink({ binding: session.peerBinding, signal: session.call, onPush: session.onPush,
    fetchIceServers: () => turn ? [turn] : [],
    RTCPeerConnectionImpl: class extends RTCPeerConnection {
      constructor(config) { super({ ...config, iceTransportPolicy: turn ? "relay" : "all" }); }
    },
  });
  if (legacy === "client") delete link.app.assetChannel;
  await session.peer(link.app);
  const context = adoptDeviceSession(session);
  const authority = greetingInFlight(context);
  const call = session.call;
  let offered = false;
  await greetBridge(call, { deviceId, strict: true,
    acceptGreeting(greeting, options) {
      offered = greeting.asset_datachannel?.version === 1;
      return session.acceptGreeting(greeting, options);
    },
    install(selection) {
      const adapter = session.installAdapter(selection);
      adoptBridgeSelection(context, selection, adapter, authority);
      return adapter;
    },
  });
  const assets = legacy ? null : await until(() => session.assets, "No acknowledged asset lane");
  requireThat(offered === (legacy !== "bridge"), "Unexpected asset capability in the greeting");
  requireThat(Boolean(session.assets) === !legacy, "Unexpected asset opener on the session");
  const { projects } = await call("project.list");
  const scope = { project_id: projects[0].project_id };
  return { session, link, call, assets, scope, pushes: () => pushes };
}

async function cancelQueued(assets, locator, call, pushes) {
  const [first, second] = await Promise.all([assets.open(locator), assets.open(locator)]);
  const waiting = new AbortController();
  try {
    const discarded = refusal(() => assets.open(locator, { range: { start: 4096, end: 8192 }, signal: waiting.signal }), ["AbortError"]);
    const before = pushes();
    await until(() => pushes() > before, "No synthetic agent push with two stalled asset readers");
    await call("board.list", {});
    waiting.abort();
    await discarded;
    await first.stream.cancel();
    const next = await assets.open(locator, { range: { start: 4096, end: 8192 }, etag: second.etag });
    await next.stream.cancel();
    return { pushed: pushes() - before, reusedSlot: true };
  } finally {
    waiting.abort();
    await Promise.allSettled([first.stream.cancel(), second.stream.cancel()]);
  }
}

async function revokeSource(assets, call, scope, sourcePath) {
  const project = await call("project.add_source", { ...scope, path: sourcePath, name: "isolated" });
  const source_id = project.sources?.find((source) => source.path === sourcePath)?.source_id
    ?? project.sources?.find((source) => source.path === sourcePath)?.id;
  requireThat(source_id, "Added source did not return its ID");
  const locator = { kind: "file", ...scope, source_id, source_path: sourcePath, path: VIDEO };
  const read = await assets.open(locator);
  await call("project.remove_source", { ...scope, source_id });
  const ended = await incomplete(read, ["asset_changed", "scope_ended"]);
  const fresh = await refusal(() => assets.open(locator), ["not_found", "invalid_params", "conflict", "unavailable"]);
  const root = await assets.open({ kind: "file", ...scope, path: VIDEO }, { range: { start: 0, end: 4096 } });
  const bytes = await assetBytes(root);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return { ended, fresh, originalRoot: { bytes: bytes.length, sha256 } };
}

globalThis.rtcAssetSmoke = async (config) => {
  const { session, link, call, assets, scope, pushes } = await connect(config);
  const locator = { kind: "file", ...scope, path: VIDEO };
  let held;
  globalThis.rtcAssetChecks = {
    async save(path) {
      let pages = 0;
      const callRpc = (method, ...args) => {
        if (method === "fs.read") pages += 1;
        return call(method, ...args);
      };
      await downloadFile({ callRpc, scope, path, deviceId: session.deviceId });
      return pages;
    },
    preview: () => preview(assets, session, scope, call),
    async slow() {
      await call("changes.subscribe", { subscription_id: "bench-output", scope: { kind: "all" }, kinds: ["state"], mode: "realtime" });
      return cancelQueued(assets, locator, call, pushes);
    },
    async hold() { held = await assets.open(locator); },
    async replaced() {
      const stale = await refusal(() => assets.open(locator, { etag: held.etag }), ["asset_changed"]);
      return { stale, ended: await incomplete(held, ["asset_changed"]) };
    },
    revoke: (sourcePath) => revokeSource(assets, call, scope, sourcePath),
    async disconnect() {
      const opened = await assets.open(locator);
      link.close("test disconnect");
      const ended = await incomplete(opened, ["network", "scope_ended"]);
      requireThat(!session.assets, "Disconnected session retained assets");
      session.close();
      return ended;
    },
  };
  return until(link.transportPath, "No selected WebRTC pair");
};
